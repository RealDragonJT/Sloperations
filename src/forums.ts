import { createHash, randomInt } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { ForumDiscord, type Incoming, type Post } from "./forum-discord.js";
import { display, formatReply, progress, type Part } from "./forum-format.js";
import type { Conversation, FileRef, Item, Run } from "./forum-source.js";
import { isActive, link, project, safe, visible, type Machine, type Row } from "./routing.js";
import { ResponseDenied } from "./t3.js";

type Mapping = {
  thread: string; project: string; name: string; post: string; cursor: number; last: string;
  title: string; updated: number; closed: number;
};
type Board = Pick<ForumDiscord, "target" | "manifest" | "active" | "check" | "history" | "start" | "write" | "update">;
type Work = { since: number; work?: string };
export type ForumPolicy = {
  threads?: string[]; all?: boolean; tokenFile: string; userdata?: string; port?: number;
};
const identity = (row: Row) => row.provider === "claudeAgent" ? "claude" :
  ["codex", "claude", "antigravity"].includes(row.provider) ? row.provider : "agent";
const titleOf = (row: Row) => safe(row.title).replace(/[\r\n]/g, " ").slice(0, 100).replace(/[\uD800-\uDBFF]$/, "");

export function fromOwner(m: Incoming, post: string, board: Board) {
  const ref = m.message_reference;
  return m.channel_id === post && (!m.guild_id || m.guild_id === board.target.guildId) &&
    m.author.id === board.target.ownerId && !m.author.bot && !m.webhook_id && !m.message_snapshots?.length &&
    ((m.type === 0 && !ref) || (m.type === 19 && ref?.message_id && (ref.type ?? 0) === 0 &&
      (!ref.channel_id || ref.channel_id === post) && (!ref.guild_id || ref.guild_id === board.target.guildId))) &&
    (m.content.trim().length > 0 || !!m.attachments?.length);
}

// One sequential worker per environment. The two cursors are independent:
// a successful T3 write must not depend on delivery of the next Discord edit.
export class Forums {
  private db: DatabaseSync;
  private work = new Map<string, Work>();
  private readonly started = Date.now();
  constructor(path: string, private board: Board, private host: Machine, private policy: ForumPolicy,
              private source: (row: Row) => Conversation,
              private questionReply?: (post: string, message: Incoming) => Promise<boolean>) {
    if (!(policy.all === true || (Array.isArray(policy.threads) && policy.threads.length))) {
      throw new Error("Forum scope required");
    }
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS binding(id INTEGER PRIMARY KEY, destination TEXT, started INTEGER);
      CREATE TABLE IF NOT EXISTS posts(thread TEXT PRIMARY KEY, project TEXT, name TEXT, post TEXT UNIQUE,
        cursor INTEGER, last TEXT, title TEXT, updated INTEGER, closed INTEGER);
      CREATE TABLE IF NOT EXISTS deliveries(post TEXT, key TEXT, marker INTEGER, digest TEXT, message TEXT,
        PRIMARY KEY(post,key));
      CREATE TABLE IF NOT EXISTS inbound(id TEXT PRIMARY KEY, post TEXT, body TEXT, files TEXT, message TEXT, run TEXT);
    `);
    const target = board.target;
    const destination = JSON.stringify([target.guildId, target.ownerId, target.botId, host.environmentId]);
    this.db.prepare("INSERT OR IGNORE INTO binding VALUES(1,?,?)").run(destination, Date.now());
    if (!this.db.prepare("SELECT 1 FROM binding WHERE destination=?").get(destination)) {
      this.db.close();
      throw new Error("Foreign forum database");
    }
  }

  close() { this.db.close(); }

  owns(post: string) {
    return !!this.db.prepare("SELECT 1 FROM posts WHERE post=?").get(post);
  }

  address(thread: string) {
    return this.db.prepare("SELECT * FROM posts WHERE thread=? AND closed=0").get(thread) as Mapping | undefined;
  }

  async verify(thread: string, name: string, post: string, closing = false) {
    const current = closing ? this.db.prepare("SELECT * FROM posts WHERE thread=?").get(thread) : this.address(thread);
    if (current?.name !== name || current.post !== post) throw new Error("Forum route disabled");
    await this.board.check(name, post);
  }

  private async deliver(p: Mapping, key: string, who: string, part: Part) {
    const hash = createHash("sha256");
    if ("files" in part) {
      for (const file of part.files) hash.update(file.name).update(file.data);
    } else hash.update(JSON.stringify(part));
    const digest = hash.digest("hex");
    const old = this.db.prepare("SELECT * FROM deliveries WHERE post=? AND key=?").get(p.post, key);
    if (old?.digest === digest) return;
    const marker = old ? Number(old.marker) : randomInt(1, 2147483647);
    const message = old?.message ? String(old.message) : undefined;
    if (!old) this.db.prepare("INSERT INTO deliveries VALUES(?,?,?,NULL,NULL)").run(p.post, key, marker);
    let recovered: string | undefined;
    if (old && !message) {
      // A crash after Discord accepted the write can lose its receipt. Check
      // every page after the last known delivery before retrying the same part.
      const last = this.db.prepare(`SELECT message FROM deliveries WHERE post=? AND message IS NOT NULL
        ORDER BY length(message) DESC,message DESC LIMIT 1`).get(p.post);
      let after = last?.message ? String(last.message) : p.post;
      for (;;) {
        const recent = await this.board.history(p.post, after);
        recovered = recent.find(m => m.webhook_id === this.board.manifest.routes[p.name]!.webhookId &&
          ("components" in part ? m.components?.[0]?.id === marker :
            m.attachments?.length === part.files.length && part.files.every((f, i) =>
              m.attachments![i]?.filename === f.name && m.attachments![i]?.size === f.data.length)))?.id;
        if (recovered || recent.length < 100) break;
        after = recent.at(-1)!.id;
      }
    }
    const id = recovered && "files" in part ? recovered :
      await this.board.write(p.name, who, part, { post: p.post, message: message ?? recovered, marker });
    this.db.prepare("UPDATE deliveries SET digest=?,message=? WHERE post=? AND key=?").run(digest, id, p.post, key);
  }

  private async inbound(p: Mapping, api: Conversation) {
    await this.verify(p.thread, p.name, p.post);
    const history = await this.board.history(p.post, p.last);
    for (const m of history) {
      // Save a lost webhook receipt before advancing the Discord cursor past it.
      if (m.webhook_id === this.board.manifest.routes[p.name]!.webhookId && m.components?.[0]?.id) {
        this.db.prepare("UPDATE deliveries SET message=? WHERE post=? AND marker=? AND message IS NULL")
          .run(m.id, p.post, m.components[0].id);
      }
      if (fromOwner(m, p.post, this.board)) {
        await this.verify(p.thread, p.name, p.post);
        const { thread } = await api.read();
        if (thread.archived) throw new Error("Thread archived");
        if (!await this.questionReply?.(p.post, m)) {
          const existing = this.db.prepare("SELECT * FROM inbound WHERE id=? AND post=?").get(m.id, p.post);
          if (!existing?.message) {
            try {
              if (safe(m.content) !== m.content || (m.attachments?.length && thread.pendingRequestCount)) {
                throw new ResponseDenied();
              }
              const files: FileRef[] = existing ? JSON.parse(String(existing.files)) : [];
              if (!existing) {
                for (const file of m.attachments ?? []) files.push(await api.upload(file, p.post));
                this.db.prepare("INSERT INTO inbound VALUES(?,?,?,?,NULL,NULL)")
                  .run(m.id, p.post, m.content, JSON.stringify(files));
              }
              await this.verify(p.thread, p.name, p.post);
              const sent = await api.send("discord-" + m.id, existing ? String(existing.body) : m.content, files);
              this.db.prepare("UPDATE inbound SET body=NULL,files=NULL,message=?,run=? WHERE id=?")
                .run(sent.messageId, sent.runId, m.id);
            } catch (error) {
              if (!(error instanceof ResponseDenied)) throw error;
              this.db.prepare("DELETE FROM inbound WHERE id=? AND message IS NULL").run(m.id);
              await this.deliver(p, "denied:" + m.id, "system", { components: [
                display("Couldn’t send that message. Continue in T3 with the thread’s existing permissions.")] });
            }
          }
        }
      }
      this.db.prepare("UPDATE posts SET last=? WHERE post=?").run(m.id, p.post);
      p.last = m.id;
    }
  }

  private async mirror(p: Mapping, row: Row, api: Conversation) {
    let cursor = p.cursor;
    const items: Item[] = [], runs = new Map<string, Run>();
    for (;;) {
      const page = await api.read(cursor);
      if (page.thread.archived) throw new Error("Archive pending");
      for (const run of page.recentRuns) runs.set(run.runId, run);
      for (const item of page.items) {
        if (!Number.isSafeInteger(item.position) || item.position <= cursor) throw new Error("Bad timeline");
        cursor = item.position;
        if (item.senderThreadId || (item.sourceThreadId && item.sourceThreadId !== row.thread) ||
            (item.visibility && item.visibility !== "local") || !item.runId || !item.messageId) continue;
        items.push(item);
      }
      if (!page.hasMore) break;
      if (!page.items.length) throw new Error("Incomplete page");
    }
    const seen = new Set(items.map(item => item.runId));
    const eligible = new Set<string>();
    const groups = new Map<string, Item[]>();
    for (const item of items) {
      if (item.type === "user_message" && item.createdBy === "user" &&
          ["web", "mobile"].includes(item.creationSource)) eligible.add(item.runId);
      if (item.type === "assistant_message" && item.createdBy === "agent" && item.creationSource === "provider") {
        const list = groups.get(item.runId) ?? [];
        list.push(item);
        groups.set(item.runId, list);
      }
    }
    const allowed = (run: string) => eligible.has(run) ||
      this.db.prepare("SELECT 1 FROM inbound WHERE run=? AND post=?").get(run, p.post);
    let checkpoint = cursor;
    this.work.delete(row.thread);
    for (const item of items) {
      const run = runs.get(item.runId);
      if (!allowed(item.runId)) continue;
      const done = run && ["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(run.status);
      if (!done) checkpoint = Math.min(checkpoint, item.position - 1);
      const owner = item.type === "user_message" && item.createdBy === "user" &&
        ["web", "mobile"].includes(item.creationSource);
      const replies = groups.get(item.runId);
      if (!owner && replies?.at(-1) !== item) continue;
      if (!owner && run && replies) {
        const updates = (done && run.status === "completed" ? replies.slice(0, -1) : replies)
          .filter(i => i.status !== "running" && i.text?.trim()).map(i => safe(i.text));
        const since = Date.parse(run.startedAt || run.requestedAt);
        if (!done) this.work.set(row.thread, { since, work: updates.at(-1)?.slice(0, 160) });
        const key = "progress:" + item.runId;
        const existing = this.db.prepare("SELECT 1 FROM deliveries WHERE post=? AND key=?").get(p.post, key);
        if (updates.length || existing || !done) {
          await this.deliver(p, key, identity(row), progress(updates.length || !done ? updates : ["Work finished."],
            since, done ? Date.parse(run.completedAt || item.updatedAt) : undefined));
        }
        if (!done || run.status !== "completed") continue;
      } else if (!owner) continue;
      const text = item.text ?? "";
      const parts = await formatReply(text);
      if (safe(text) === text) {
        try {
          for (const file of api.files(item)) parts.push({ files: [file] });
        } catch {
          parts.push({ components: [display("An attachment is unavailable here. Open the original in T3.")] });
        }
      }
      for (const [index, part] of parts.entries()) {
        await this.deliver(p, item.messageId + ":" + index, owner ? "owner" : identity(row), part);
      }
    }
    for (const run of runs.values()) {
      // recentRuns includes older completed runs even when this page contains no
      // messages for them. Never overwrite their collapsed history on later turns.
      if (!seen.has(run.runId) || !allowed(run.runId) || groups.has(run.runId)) continue;
      const since = Date.parse(run.startedAt || run.requestedAt);
      const key = "progress:" + run.runId;
      if (run.status === "running") {
        this.work.set(row.thread, { since });
        await this.deliver(p, key, identity(row), progress([], since));
      } else if (run.completedAt && this.db.prepare("SELECT 1 FROM deliveries WHERE post=? AND key=?").get(p.post, key)) {
        await this.deliver(p, key, identity(row), progress(["Run " + run.status + "."], since, Date.parse(run.completedAt)));
      }
    }
    this.db.prepare("UPDATE posts SET cursor=?,updated=? WHERE post=?").run(checkpoint, row.updated, p.post);
  }

  private async syncPost(row: Row, name: string, active: Map<string, Post>) {
    const api = this.source(row);
    const title = titleOf(row);
    let p = this.db.prepare("SELECT * FROM posts WHERE thread=?").get(row.thread) as Mapping | undefined;
    if (!p) {
      const baseline = await api.read();
      if (baseline.thread.archived) return;
      // A new allowlist after a restart must not import old conversations.
      const cursor = row.created >= this.started ? -1 : baseline.items.at(-1)?.position ?? -1;
      const post = await this.board.start(name, title, link(this.host.environmentId, row.thread), active);
      this.db.prepare("INSERT INTO posts VALUES(?,?,?,?,?,?,?,0,0)").run(row.thread, row.project, name,
        post, cursor, post, title);
      p = this.address(row.thread)!;
    } else {
      if (p.project !== row.project || p.name !== name) throw new Error("Route changed");
      const current = active.get(p.post);
      if (!current || current.name !== title || p.closed) {
        await this.board.update(name, p.post, title, false);
        this.db.prepare("UPDATE posts SET title=?,closed=0 WHERE post=?").run(title, p.post);
      }
      if (!current || current.last_message_id !== p.last) await this.inbound(p, api);
    }
    if (p.updated !== row.updated || isActive(row) || this.work.has(row.thread)) await this.mirror(p, row, api);
  }

  async sync(rows: Row[]) {
    const active = await this.board.active();
    const open = rows.filter(r => visible(this.host, r) &&
      (this.policy.all === true || this.policy.threads?.includes(r.thread)));
    let failed = false;
    for (const p of this.db.prepare("SELECT * FROM posts WHERE closed=0").all() as Mapping[]) {
      if (open.some(r => r.thread === p.thread)) continue;
      try {
        if (active.has(p.post)) await this.board.update(p.name, p.post, p.title, true);
        this.db.prepare("UPDATE posts SET closed=1 WHERE post=?").run(p.post);
        this.work.delete(p.thread);
      } catch { failed = true; }
    }
    let remaining = 3;
    for (const row of open) {
      // Pace first-time setup independently of activity in existing posts.
      if (!this.db.prepare("SELECT 1 FROM posts WHERE thread=?").get(row.thread)) {
        if (!remaining) continue;
        remaining--;
      }
      const slug = project(this.host, row);
      const name = this.board.manifest.routes[slug]?.forum ? slug : "miscellaneous";
      try { await this.syncPost(row, name, active); }
      catch { failed = true; }
    }
    if (failed) throw new Error("Forum sync incomplete");
    return this.work;
  }
}
