import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Input, Topic } from "./t3.js";
import type { Owner } from "./discord.js";

export type Ticket = Input & {
  machine: string;
  nonce: string;
  messageId: string | null;
  panel: string | null;
  pendingSince: number | null;
  discordAnswer: number;
  fingerprint: string | null;
  state: "queued" | "open" | "local" | "uncertain" | "closed" | "done";
};

// One worker per database. The ledger never stores the question or reply text.
export class Ledger {
  private readonly db: DatabaseSync;

  constructor(path: string, owner: Owner) {
    if (!owner.userId || !owner.dmChannelId) throw new Error("Owner and DM channel required");
    const db = this.db = new DatabaseSync(path);
    db.exec(`
      CREATE TABLE IF NOT EXISTS recipient (
        id INTEGER PRIMARY KEY CHECK (id = 1), userId TEXT, dmChannelId TEXT
      );
      CREATE TABLE IF NOT EXISTS streams (
        machine TEXT, topic TEXT, cursor TEXT NOT NULL, PRIMARY KEY(machine, topic)
      );
      CREATE TABLE IF NOT EXISTS pending_gaps (machine TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS tickets (
        machine TEXT, threadId TEXT, requestId TEXT, kind TEXT NOT NULL,
        nonce TEXT NOT NULL UNIQUE, messageId TEXT UNIQUE, fingerprint TEXT,
        state TEXT NOT NULL, PRIMARY KEY(machine, threadId, requestId)
      );
    `);
    const columns = db.prepare("PRAGMA table_info(tickets)").all().map(c => c.name);
    if (!columns.includes("panel")) db.exec("ALTER TABLE tickets ADD COLUMN panel TEXT");
    // A null timestamp keeps previously posted cards on their original close path.
    if (!columns.includes("pendingSince")) {
      db.exec("ALTER TABLE tickets ADD COLUMN pendingSince INTEGER");
    }
    if (!columns.includes("discordAnswer")) {
      db.exec("ALTER TABLE tickets ADD COLUMN discordAnswer INTEGER NOT NULL DEFAULT 0");
    }
    db.prepare("INSERT OR IGNORE INTO recipient VALUES (1, ?, ?)").run(owner.userId, owner.dmChannelId);
    if (!db.prepare("SELECT 1 FROM recipient WHERE userId=? AND dmChannelId=?")
      .get(owner.userId, owner.dmChannelId)) {
      db.close();
      throw new Error("Use a separate ledger per Discord account and DM channel");
    }
  }

  cursor(machine: string, topic: Topic) {
    const row = this.db.prepare("SELECT cursor FROM streams WHERE machine=? AND topic=?")
      .get(machine, topic);
    return row ? String(row.cursor) : null;
  }

  savePage(machine: string, topic: Topic, page: { events: Input[]; cursor: string; truncated: boolean }) {
    const resolved = topic === "thread.input_resolved";
    const insert = this.db.prepare(`
      INSERT INTO tickets (machine, threadId, requestId, kind, nonce, state, pendingSince)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(machine, threadId, requestId) DO UPDATE SET state='closed'
        WHERE excluded.state='closed' AND tickets.state != 'done'
    `);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = Date.now();
      for (const e of page.events) {
        // Linked snapshots have IDs only. Duplicate events never restart the clock.
        const opened = Date.parse(e.occurredAt ?? "");
        insert.run(machine, e.threadId, e.requestId, e.kind,
          randomBytes(12).toString("hex"), resolved ? "closed" : "queued",
          Number.isFinite(opened) ? Math.min(opened, now) : now);
      }
      if (page.truncated) {
        this.db.prepare("INSERT OR IGNORE INTO pending_gaps VALUES (?)").run(machine);
      }
      this.db.prepare("INSERT OR REPLACE INTO streams VALUES (?, ?, ?)").run(machine, topic, page.cursor);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  takeGap(machine: string) {
    return this.db.prepare("DELETE FROM pending_gaps WHERE machine=?").run(machine).changes > 0;
  }

  active(machine: string) {
    return this.db.prepare("SELECT * FROM tickets WHERE machine=? AND state != 'done'")
      .all(machine) as Ticket[];
  }

  lookup(messageId: string) {
    return this.db.prepare("SELECT * FROM tickets WHERE messageId=?").get(messageId) as Ticket | undefined;
  }

  // A nonce retry may return the original message even if the question ID
  // or options changed without changing the visible text.
  pinDM(t: Ticket, hash: string) {
    this.db.prepare("UPDATE tickets SET fingerprint=? WHERE nonce=? AND fingerprint IS NULL").run(hash, t.nonce);
  }

  pinPanel(t: Ticket, panel: string) {
    this.db.prepare("UPDATE tickets SET panel=? WHERE nonce=? AND panel IS NULL").run(panel, t.nonce);
  }

  delivered(t: Ticket, messageId: string, fingerprint: string | null) {
    if (!messageId) throw new Error("Discord returned no message ID");
    this.db.prepare("UPDATE tickets SET messageId=?, fingerprint=?, state=? WHERE nonce=?")
      .run(messageId, fingerprint, fingerprint ? "open" : "local", t.nonce);
  }

  markUncertain(t: Ticket, answering: boolean) {
    // A lost response receipt must preserve the Discord confirmation across restarts.
    this.db.prepare("UPDATE tickets SET state='uncertain', discordAnswer=? WHERE nonce=?")
      .run(Number(answering), t.nonce);
    t.discordAnswer = Number(answering);
  }

  mark(t: Ticket, state: Ticket["state"]) {
    this.db.prepare("UPDATE tickets SET state=? WHERE nonce=?").run(state, t.nonce);
  }

  close() {
    this.db.close();
  }
}
