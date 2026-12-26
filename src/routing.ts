import { createHash } from "node:crypto";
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
  // Runtime-only routing hints. Never used by question panels.
  discovered?: Record<string, string>;
};
type Row = Awaited<ReturnType<T3["threads"]>>["threads"][number];
type Tracking = { watermark: number; active: Row[]; online?: boolean; baselineComplete?: boolean; label?: string };
const live = ["queued", "preparing", "starting", "running", "waiting"];
const isActive = (row: Row) => row.waiting || live.includes(row.status);
const green = 0x38bd91, blue = 0x609cff, red = 0xf16969, amber = 0xf5bd58, gray = 0x919baa;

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
async function scan(t3: T3, previous?: Tracking) {
  const rows = new Map<string, Row>();
  for (const statuses of [live, undefined]) {
    let cursor: number | undefined;
    do {
      const page = await t3.threads(statuses, cursor);
      for (const row of page.threads) {
        const found = rows.get(row.thread);
        if (!found || row.updated >= found.updated) rows.set(row.thread, row);
      }
      // Older databases only recorded the first page. Backfill them once too.
      if (!statuses && previous?.baselineComplete && page.threads.some(r => r.updated < previous.watermark)) break;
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
    let failed = false;
    const rows = this.db.prepare("SELECT * FROM cards WHERE dirty=1 ORDER BY rowid").all() as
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

  // Drop undelivered cards instead of announcing obsolete work. Delivered
  // messages keep their IDs for retries and for a route that moves back.
  private retireCards(key: string, title: string, description: string, currentProject?: string) {
    const rows = this.db.prepare("SELECT channel,message,payload FROM cards WHERE key=?").all(key);
    for (const row of rows) {
      const channel = String(row.channel);
      if (channel === "completed" || channel === "failures") continue;
      if (currentProject && [currentProject, "active-tasks", "needs-attention"].includes(channel)) continue;
      if (!row.message) {
        this.db.prepare("DELETE FROM cards WHERE key=? AND channel=?").run(key, channel);
        continue;
      }
      const { identity } = JSON.parse(String(row.payload)) as Notice;
      this.queue(key, channel, { identity, title, description, color: gray });
    }
  }

  inventory(members: Machine[]) {
    const present = new Set(members.map(m => m.environmentId));
    const summary = members.map(m => m.alias + " · " +
      (m.discovered ? Object.keys(m.discovered).length + " projects" : "inventory pending"));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // hosts.alias stores the environment ID. Read persisted snapshots so
      // links removed while this process was stopped are reconciled too.
      for (const saved of this.db.prepare("SELECT alias,snapshot FROM hosts").all()) {
        const id = String(saved.alias);
        if (present.has(id)) continue;
        const old: Tracking = JSON.parse(String(saved.snapshot));
        const title = (old.label ?? "T3 source") + " · Inactive";
        const reason = "Monitoring stopped. The final task status is unknown.";
        for (const row of old.active) {
          this.retireCards(JSON.stringify([id, row.thread, row.run]), title, reason);
        }
        this.retireCards("connection:" + id, title, "This source is no longer in the fleet.");
        this.db.prepare("DELETE FROM hosts WHERE alias=?").run(id);
        if (old.label) this.failures.delete(old.label);
      }
      this.queue("inventory", "machine-status", { identity: "system", title: "T3 fleet",
        description: summary.sort().join("\n").slice(0, 4000), color: blue });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  online(host: string, count: number, revision?: string) {
    this.queue("router", "activity-log", { identity: "coordinator", title: "Event routing enabled",
      description: host + " · " + count + " configured T3 environments", color: blue });
    if (revision && /^[a-f0-9]{40}$/.test(revision)) {
      this.queue("release:" + revision, "deployments", { identity: "system", title: "Sloperations started",
        description: host + " · Revision " + revision.slice(0, 8), color: green });
    }
  }

  private run(m: Machine, row: Row) {
    const key = JSON.stringify([m.environmentId, row.thread, row.run]);
    const ref = createHash("sha256").update(key).digest("hex").slice(0, 7);
    const project = (m.threads && Object.hasOwn(m.threads, row.thread) && m.threads[row.thread]) ||
      (m.projects && Object.hasOwn(m.projects, row.project) && m.projects[row.project]) ||
      (m.discovered && Object.hasOwn(m.discovered, row.project) && m.discovered[row.project]) || "miscellaneous";
    const active = isActive(row);
    const success = row.status === "completed";
    const failed = row.status === "failed";
    const [label, color] = row.waiting ? ["Needs attention", amber] as const
      : active ? [row.status === "waiting" ? "Waiting" : "In progress", blue] as const
      : success ? ["Completed", green] as const : failed ? ["Failed", red] as const
      : [row.status === "ended" ? "No longer active" : "Stopped", gray] as const;
    const link = row.waiting && this.questionUrl?.(m.alias, row.thread);
    const notice: Notice = {
      identity: row.provider === "claudeAgent" ? "claude" :
        ["codex", "claude", "antigravity"].includes(row.provider) ? row.provider : "agent",
      title: label + " · " + project,
      description: (row.delegated ? "Delegated · " : "") + (row.category ?? "Agent task") +
        " · " + m.alias + " · Run " + ref + (link ? "\n[View question](" + link + ")" :
        row.waiting ? "\nCheck your DMs or open T3." : ""),
      url: "https://app.t3.codes/threads/" + encodeURIComponent(m.environmentId) + "/" + encodeURIComponent(row.thread),
      color,
    };
    this.retireCards(key, "Moved · " + project, "Follow this task in #" + project + ".", project);
    this.queue(key, project, notice);
    this.queue(key, "active-tasks", notice, !active);
    this.queue(key, "needs-attention", row.waiting ? notice :
      { ...notice, title: "Closed · " + project }, !row.waiting);
    if (!active && (success || failed)) this.queue(key, success ? "completed" : "failures", notice);
  }

  private status(m: Machine, previous: Tracking | undefined, next: Tracking) {
    if (previous?.online !== next.online) {
      this.queue("connection:" + m.environmentId, "machine-status", {
        identity: "system", title: m.alias + (next.online ? " · Connected" : " · Unreachable"),
        description: next.online ? "T3 is responding." : "Three consecutive T3 syncs failed.",
        color: next.online ? green : red,
      });
    }
    this.db.prepare("INSERT OR REPLACE INTO hosts VALUES (?,?)")
      .run(m.environmentId, JSON.stringify({ ...next, label: m.alias }));
  }

  async sync(m: Machine, t3: T3, bridge?: Pick<Bridge, "reconcile">, excludeProject?: string) {
    const saved = this.db.prepare("SELECT snapshot FROM hosts WHERE alias=?").get(m.environmentId);
    const previous: Tracking | undefined = saved && JSON.parse(String(saved.snapshot));
    let rows: Row[];
    try {
      rows = await scan(t3, previous?.watermark === -1 ? undefined : previous);
      this.failures.delete(m.alias);
    } catch (error) {
      const count = (this.failures.get(m.alias) ?? 0) + 1;
      this.failures.set(m.alias, count);
      if (count === 3) this.status(m, previous, { watermark: -1, active: [], ...previous, online: false });
      throw error;
    }
    const visible = rows.filter(r => r.project !== excludeProject);
    const active = visible.filter(isActive);
    // Resolve the bot message before queuing the attention card. An unavailable
    // question must not prevent independent status updates from being recorded.
    let questionsFailed = false;
    if (bridge) {
      try {
        const pending: Input[] = [];
        for (const r of active.filter(r => r.waiting)) {
          const ids = await t3.pendingIds(r.thread);
          for (const requestId of ids) pending.push({ threadId: r.thread, requestId, kind: "user_input" });
          if (!ids.length) pending.push({ threadId: r.thread, requestId: "review/" + r.run, kind: "approval" });
        }
        await bridge.reconcile(m.alias, pending);
      } catch { questionsFailed = true; }
    }
    const watermark = Math.max(previous?.watermark ?? 0, ...rows.map(r => r.updated));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const old of previous?.active ?? []) {
        if (!visible.some(r => r.thread === old.thread && r.run === old.run)) {
          this.run(m, { ...old, status: "ended", waiting: false });
        }
      }
      const remember = this.db.prepare("INSERT OR REPLACE INTO observed VALUES (?,?,?,?)");
      const lookup = this.db.prepare("SELECT run,status FROM observed WHERE environment=? AND thread=?");
      for (const row of visible) {
        const known = lookup.get(m.environmentId, row.thread);
        // Renaming an old thread can bump updatedAt without a new run.
        const changed = known?.run !== row.run || known?.status !== row.status;
        if (isActive(row) || (row.run && changed && previous && previous.watermark >= 0 &&
            (known || previous.baselineComplete) &&
            (previous.active.some(r => r.thread === row.thread && r.run === row.run) ||
              row.updated > previous.watermark))) this.run(m, row);
        if (changed) remember.run(m.environmentId, row.thread, row.run, row.status);
      }
      this.status(m, previous, { watermark, active, online: true, baselineComplete: true });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    if (questionsFailed) throw new Error("Question sync pending");
  }

  close() { this.db.close(); }
}
