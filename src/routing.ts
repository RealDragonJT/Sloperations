import { DatabaseSync } from "node:sqlite";
import type { Bridge } from "./bridge.js";
import type { Notice, Publish } from "./publish.js";
import type { Input, T3 } from "./t3.js";
import { collect } from "./operations.js";

export type Machine = {
  alias: string;
  environmentId: string;
  projects?: Record<string, string>;
  threads?: Record<string, string>;
  shareQuestions?: boolean;
  questionChannels?: string[];
  forums?: import("./forums.js").ForumPolicy;
  // Runtime-only routing hints. Never used by question panels.
  statusOnly?: boolean;
  discovered?: Record<string, string>;
};
export type Row = Awaited<ReturnType<T3["threads"]>>["threads"][number];
type Task = Row & { slug: string; since: number; work?: string };
type Tracking = { watermark: number; active: Task[]; blocked?: Task[]; online?: boolean; label?: string };
const live = ["queued", "preparing", "starting", "running", "waiting"];
export const isActive = (row: Row) => row.waiting || live.includes(row.status);

export function project(m: Machine, r: Row) {
  for (const [map, id] of [[m.threads, r.thread], [m.projects, r.project], [m.discovered, r.project]] as const) {
    if (map && Object.hasOwn(map, id)) return map[id]!;
  }
  return "miscellaneous";
}

export function visible(m: Machine, r: Row) {
  if (m.statusOnly || r.delegated || r.hidden || !r.title) return false;
  if (m.threads && Object.hasOwn(m.threads, r.thread)) return true;
  return r.personal && !/\b(benchmarks?|bench|smoke[- ]?test|temporary|temp|automation|automated|subagent|canary|reviewer)\b|^(?:test\b|review\b|\[test\]|code review|qa\b|sandbox\b)|\b(?:test thread|startup test|round trip test|test ping|scratch thread)\b|\b(?:pr|code) review\b/i.test(r.title);
}

export function link(environment: string, thread: string) {
  return "https://app.t3.codes/threads/" + encodeURIComponent(environment) + "/" + encodeURIComponent(thread);
}

export function safe(text: string) {
  return /-----BEGIN .*PRIVATE KEY|(?:password|secret|api[_-]?key|token)\s*["']?\s*[:=]\s*\S+|\b(?:Bearer\s+\S+|gh[pousr]_\w{20,}|sk-[\w-]{16,})|\/api\/webhooks\/\d+\//i.test(text)
    ? "Sensitive content omitted. Open in T3." : text;
}

export function machines(list: Machine[], local: string) {
  if (!Array.isArray(list) || !list.some(m => m.alias === local) ||
      new Set(list.map(m => m.alias)).size !== list.length ||
      new Set(list.map(m => m.environmentId)).size !== list.length) throw new Error("Invalid fleet");
  for (const m of list) {
    if (typeof m.alias !== "string" || !/^[a-z0-9_-]{1,64}$/i.test(m.alias) ||
        typeof m.environmentId !== "string" || !/^[a-z0-9_-]{1,128}$/i.test(m.environmentId) ||
        [m.projects, m.threads].some(map => map !== undefined &&
          (typeof map !== "object" || !map || Array.isArray(map) ||
          Object.values(map).some(s => typeof s !== "string" || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(s))))) {
      throw new Error("Invalid machine");
    }
  }
  return list;
}

// Combine a complete active set with recent outcomes. A partial snapshot is
// never evidence that a question closed or a machine has no active tasks.
async function scan(t3: T3) {
  const rows = new Map<string, Row>();
  for (const statuses of [live, undefined]) {
    let cursor: number | undefined;
    do {
      const page = await t3.threads(statuses, cursor);
      for (const row of page.threads) {
        const found = rows.get(row.thread);
        if (!found || row.updated >= found.updated) rows.set(row.thread, row);
      }
      cursor = page.next ?? undefined;
    } while (cursor !== undefined);
  }
  return [...rows.values()];
}

export class Router {
  private db: DatabaseSync;
  private failures = new Map<string, number>();

  constructor(path: string, private publish: Publish, destination = "test",
              private questionUrl?: (machine: string, thread: string) => string | undefined) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hosts (alias TEXT PRIMARY KEY, snapshot TEXT);
      CREATE TABLE IF NOT EXISTS destination (id INTEGER PRIMARY KEY, target TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS observed (environment TEXT, thread TEXT, run TEXT, status TEXT,
        PRIMARY KEY(environment, thread));
      CREATE TABLE IF NOT EXISTS cards (
        key TEXT, channel TEXT, message TEXT, payload TEXT, dirty INTEGER,
        PRIMARY KEY(key, channel)
      );
    `);
    this.db.prepare("INSERT OR IGNORE INTO destination VALUES (1,?)").run(destination);
    if (!this.db.prepare("SELECT 1 FROM destination WHERE id=1 AND target=?").get(destination)) {
      this.db.close();
      throw new Error("Routing database belongs to another destination");
    }
  }

  private queue(key: string, channel: string, notice: Notice, editOnly = false) {
    if (editOnly && !this.db.prepare("SELECT 1 FROM cards WHERE key=? AND channel=?").get(key, channel)) return;
    this.db.prepare(`INSERT INTO cards VALUES (?, ?, NULL, ?, 1)
      ON CONFLICT(key,channel) DO UPDATE SET payload=excluded.payload, dirty=1
      WHERE cards.payload != excluded.payload`).run(key, channel, JSON.stringify(notice));
  }

  // One sequential worker. Only acknowledge the version actually delivered.
  async flush() {
    this.overviews();
    let failed = false;
    const rows = this.db.prepare("SELECT * FROM cards WHERE dirty=1 AND (key LIKE 'operation:%' OR key IN ('overview','attention')) ORDER BY rowid").all() as
      { key: string; channel: string; message: string | null; payload: string }[];
    for (const r of rows) {
      try {
        const id = await this.publish(r.channel, JSON.parse(r.payload), r.message ?? undefined);
        this.db.prepare("UPDATE cards SET dirty=0,message=? WHERE key=? AND channel=? AND payload=?")
          .run(id, r.key, r.channel, r.payload);
      } catch {
        failed = true;
      }
    }
    if (failed) throw new Error("Pending deliveries");
  }

  collect(directory: string) {
    collect(directory, (key, channel, notice) => this.queue(key, channel, notice));
  }

  inventory(members: Machine[]) {
    const present = new Set(members.map(m => m.environmentId));
    for (const { alias } of this.db.prepare("SELECT alias FROM hosts").all()) {
      if (!present.has(String(alias))) this.db.prepare("DELETE FROM hosts WHERE alias=?").run(String(alias));
    }
  }

  private overviews() {
    const active: string[] = [], attention: string[] = [];
    for (const { alias, snapshot } of this.db.prepare("SELECT * FROM hosts ORDER BY alias").all()) {
      const host: Tracking = JSON.parse(String(snapshot));
      if (!host.label) continue;
      if (host.online === false) {
        attention.push("**" + host.label + "** · T3 unreachable after three checks");
        continue;
      }
      const tasks = [...host.active, ...host.blocked ?? []];
      // T3 reorders its list on every update, even when no visible field changed.
      tasks.sort((a, b) => a.since - b.since || a.thread.localeCompare(b.thread));
      for (const row of tasks) {
        if (!row.slug || !row.title) continue; // Old snapshots contain only redacted categories.
        const url = link(String(alias), row.thread);
        const title = safe(row.title).replace(/[\r\n[\]()<>@*_~`]/g, " ").slice(0, 90);
        const head = "[" + title + "](" + url + ")\n" + row.slug + " · " + host.label;
        if (isActive(row)) {
          active.push(head + " · " + row.model.slice(0, 60) + " · <t:" + Math.floor(row.since / 1000) +
            ":R>\n" + (row.waiting ? "Waiting for input" : row.work || row.status));
        }
        if (row.waiting || !isActive(row)) {
          const question = row.waiting && this.questionUrl?.(host.label, row.thread);
          attention.push(head + " · " + (question ? "[Answer in Discord](" + question + ")" :
            row.waiting ? "Review in T3" : "Failed · check in T3"));
        }
      }
    }
    const summary = (rows: string[], empty: string) => {
      let text = "";
      for (const [i, row] of rows.entries()) {
        if (text.length + row.length > 3950) return text + "\n+" + (rows.length - i) + " more in T3";
        text += (text ? "\n\n" : "") + row;
      }
      return text || empty;
    };
    this.queue("overview", "active-tasks", { identity: "system", title: "Active tasks",
      description: summary(active, "No active tasks."), color: 0x609cff }, !active.length);
    this.queue("attention", "needs-attention", { identity: "system", title: "Needs attention",
      description: summary(attention, "All clear."), color: attention.length ? 0xf5bd58 : 0x38bd91 }, !attention.length);
  }

  private status(m: Machine, next: Tracking) {
    this.db.prepare("INSERT OR REPLACE INTO hosts VALUES (?,?)")
      .run(m.environmentId, JSON.stringify({ ...next, label: m.alias }));
  }

  async sync(m: Machine, t3: T3, bridge?: Pick<Bridge, "reconcile">, excludeProject?: string,
             mirror?: (rows: Row[]) => Promise<Map<string, { since: number; work?: string }>>) {
    const saved = this.db.prepare("SELECT snapshot FROM hosts WHERE alias=?").get(m.environmentId);
    const previous: Tracking | undefined = saved && JSON.parse(String(saved.snapshot));
    let rows: Row[];
    try {
      rows = (await scan(t3)).filter(r => r.project !== excludeProject);
      this.failures.delete(m.alias);
    } catch (error) {
      const count = (this.failures.get(m.alias) ?? 0) + 1;
      this.failures.set(m.alias, count);
      if (count === 3) this.status(m, { watermark: -1, active: [], ...previous, online: false });
      throw error;
    }
    let incomplete = false;
    const progress = await mirror?.(rows).catch(() => { incomplete = true; return undefined; });
    const active: Task[] = [], blocked: Task[] = [];
    const lookup = this.db.prepare("SELECT run,status FROM observed WHERE environment=? AND thread=?");
    const remember = this.db.prepare("INSERT OR REPLACE INTO observed VALUES (?,?,?,?)");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const row of rows.filter(r => visible(m, r))) {
        const old = previous?.active.find(r => r.thread === row.thread && r.run === row.run);
        const task = { ...row, title: safe(row.title), model: safe(row.model), slug: project(m, row), since: old?.since ?? row.updated, ...progress?.get(row.thread) };
        if (isActive(row)) active.push(task);
        const known = lookup.get(m.environmentId, row.thread);
        // A failure must survive another complete scan. Never page for a historical failure.
        let status = row.status;
        if (row.run && row.status === "failed" && previous && previous.watermark >= 0) {
          if (known?.run === row.run && known.status === "unresolved") {
            status = "unresolved";
            blocked.push(task);
          } else if (old || (known && known.run !== row.run) ||
                     (!known && row.created > previous.watermark)) status = "unresolved";
        }
        if (known?.run !== row.run || known?.status !== status) remember.run(m.environmentId, row.thread, row.run, status);
      }
      this.status(m, { watermark: Math.max(previous?.watermark ?? 0, ...rows.map(r => r.updated)), active, blocked, online: true });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (bridge) {
      const pending: Input[] = [];
      for (const r of active.filter(r => r.waiting)) {
        const ids = await t3.pendingIds(r.thread);
        for (const requestId of ids) pending.push({ threadId: r.thread, requestId, kind: "user_input" });
        if (!ids.length) pending.push({ threadId: r.thread, requestId: "review/" + r.run, kind: "approval" });
      }
      await bridge.reconcile(m.alias, pending);
    }
    if (incomplete) throw new Error("Forum sync pending");
  }

  close() { this.db.close(); }
}
