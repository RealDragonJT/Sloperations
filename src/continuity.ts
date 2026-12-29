import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { body, type Discord, type Owner } from "./discord.js";
import { active } from "./activity.js";
import type { Attachments } from "./attachments.js";
import { IntakeError } from "./intake.js";
import { transaction } from "./handoffs.js";
import { guildTables } from "./guild.js";
import { withdrawRequests } from "./requests.js";

export type Profile = Owner & { project: string; bot: string };
export type Policy = {
  zone: string; quiet?: [number, number]; social: boolean; attachments?: boolean; video?: boolean; nativeVideo?: boolean;
  guilds?: boolean;
};

export function policy(env: NodeJS.ProcessEnv): Policy {
  const zone = env.COORDINATOR_TIMEZONE || "UTC";
  new Intl.DateTimeFormat("en", { timeZone: zone });
  const hours = env.COORDINATOR_QUIET_HOURS;
  const social = env.COORDINATOR_SOCIAL === "true";
  const video = env.COORDINATOR_VIDEO === "true";
  const files = env.COORDINATOR_ATTACHMENTS === "true"
    ? { attachments: true, video, nativeVideo: video && env.COORDINATOR_NATIVE_VIDEO === "true" } : {};
  const guilds = env.COORDINATOR_GUILDS === "true" ? { guilds: true } : {};
  if (!hours) return { zone, social, ...files, ...guilds };
  if (!/^([01]?\d|2[0-3])-([01]?\d|2[0-3])$/.test(hours)) throw new Error("Invalid quiet hours");
  const [a, b] = hours.split("-").map(Number) as [number, number];
  if (a === b) throw new Error("Invalid quiet hours");
  return { zone, quiet: [a, b], social, ...files, ...guilds };
}

function quiet(now: number, p: Policy) {
  if (!p.quiet) return false;
  const h = Number(new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit", hourCycle: "h23", timeZone: p.zone,
  }).format(now));
  const [a, b] = p.quiet;
  return a < b ? h >= a && h < b : h >= a || h < b;
}

const binding = (p: Profile) => JSON.stringify([p.project, p.userId, p.dmChannelId, p.bot]);

// Making server chat unavailable stops leftover tool processes and cancels what they queued.
function withdraw(db: DatabaseSync, key: string) {
  transaction(db, () => {
    if (db.prepare("UPDATE profile SET policy=json_remove(policy,'$.guilds') WHERE id=1 AND binding=?").run(key).changes) {
      db.exec("DELETE FROM guild_outbox WHERE sent IS NULL");
      // An older database has no requests yet.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guild_requests'").get()) withdrawRequests(db);
    }
  });
}

// For a bridge started without coordinator tools, which never opens the store.
export function withdrawGuilds(file: string, profile: Profile) {
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=5000");
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guild_outbox'").get()) withdraw(db, binding(profile));
  } finally { db.close(); }
}

// The bridge binds its private database once. A project-scoped tool process
// can open only this initialized profile, and never chooses a destination.
export function openStore(file: string, project: string, profile?: Profile, settings?: Policy) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA secure_delete=ON");
    if (profile && settings) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS profile (id INTEGER PRIMARY KEY, binding TEXT, policy TEXT);
        CREATE TABLE IF NOT EXISTS owner_activity (source TEXT PRIMARY KEY, at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS memories (
          key TEXT PRIMARY KEY, kind TEXT, text TEXT, source TEXT, updated INTEGER
        );
        CREATE TABLE IF NOT EXISTS assignments (
          id TEXT PRIMARY KEY, target TEXT, summary TEXT, state TEXT, updated INTEGER
        );
        CREATE TABLE IF NOT EXISTS handoffs (
          id TEXT PRIMARY KEY, environmentId TEXT NOT NULL, threadId TEXT NOT NULL, runId TEXT NOT NULL,
          notify INTEGER NOT NULL, checked INTEGER, outcome TEXT,
          UNIQUE(environmentId,threadId,runId)
        );
        CREATE INDEX IF NOT EXISTS handoffs_pending ON handoffs(checked) WHERE outcome IS NULL;
        CREATE TABLE IF NOT EXISTS deferred_runs (
          id TEXT NOT NULL, environmentId TEXT NOT NULL, threadId TEXT NOT NULL, runId TEXT NOT NULL,
          UNIQUE(environmentId,threadId,runId)
        );
        CREATE INDEX IF NOT EXISTS deferred_assignment ON deferred_runs(id);
        CREATE TABLE IF NOT EXISTS notifications (
          id TEXT PRIMARY KEY, kind TEXT, content TEXT, created INTEGER, sent INTEGER,
          receipt TEXT, attempts INTEGER DEFAULT 0, retry INTEGER DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS notification_pending ON notifications(retry) WHERE sent IS NULL;
        CREATE TABLE IF NOT EXISTS file_progress (id TEXT PRIMARY KEY, confirmed INTEGER, failure TEXT);
        CREATE TABLE IF NOT EXISTS file_jobs (id TEXT PRIMARY KEY, count INTEGER, status TEXT);
        ${guildTables}
      `);
      // Also protect upgrades of an existing conversation database.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation'").get() &&
          db.prepare("SELECT 1 FROM conversation WHERE owner<>? OR channel<>? OR project<>?")
            .get(profile.userId, profile.dmChannelId, project)) throw new Error("Conversation mismatch");
      if (!project || project !== profile.project) throw new Error("Wrong project");
      const key = binding(profile);
      db.prepare("INSERT OR IGNORE INTO profile VALUES (1,?,?)").run(key, JSON.stringify(settings));
      if (!db.prepare("UPDATE profile SET policy=? WHERE id=1 AND binding=?")
        .run(JSON.stringify(settings), key).changes) throw new Error("Wrong owner or bot");
      if (!settings.guilds) withdraw(db, key);
    }
    const row = db.prepare("SELECT binding FROM profile WHERE id=1").get();
    if (!project || !row || JSON.parse(String(row.binding))[0] !== project) throw new Error("Wrong project");
    return db;
  } catch (error) { db.close(); throw error; }
}

export type Kind = "reminder" | "task" | "social";

export function settings(db: DatabaseSync): Policy {
  return JSON.parse(String(db.prepare("SELECT policy FROM profile WHERE id=1").get()!.policy));
}

// Quiet hours, unless the owner is active anyway.
export function resting(db: DatabaseSync, now: number, includeT3: boolean) {
  return quiet(now, settings(db)) && !active(db, now, includeT3);
}

const socialLifetime = 15 * 60000;

function socialAllowed(db: DatabaseSync, now: number, p: Policy, reservePending: boolean) {
  if (!p.social || quiet(now, p)) return false;
  // Only a receipt counts as delivery. Reserve one slot while a live social
  // message is queued, but never count the pending row against its own send.
  if (reservePending && db.prepare(`SELECT 1 FROM notifications
    WHERE kind='social' AND sent IS NULL AND created>=?`).get(now - socialLifetime)) return false;
  const counts = db.prepare(`SELECT COUNT(*) AS n, MAX(sent) AS last FROM notifications
    WHERE kind='social' AND receipt IS NOT NULL AND sent>?`).get(now - 24 * 3600000)!;
  return Number(counts.n) < 2 && (counts.last === null || now - Number(counts.last) >= 4 * 3600000);
}

export function enqueue(db: DatabaseSync, id: string, kind: Kind, content: string, now = Date.now(),
                        attach?: (id: string, now: number) => void,
                        final?: { runId: string; outcome: "completed" | "failed" | "cancelled" }) {
  return transaction(db, () => {
    const prior = db.prepare("SELECT sent,receipt FROM notifications WHERE id=?").get(id);
    if (prior) return { status: prior.sent === null ? "queued" : prior.receipt ? "delivered" : "suppressed",
      duplicate: true };
    const handoff = db.prepare("SELECT notify,runId,outcome FROM handoffs WHERE id=?").get(id);
    if (handoff && (!handoff.notify || kind !== "task")) return { status: "suppressed" };
    const deferred = db.prepare("SELECT 1 FROM deferred_runs WHERE id=?").get(id);
    if (!handoff && db.prepare(`SELECT 1 FROM deferred_runs WHERE runId=?
      UNION ALL SELECT 1 FROM handoffs WHERE runId=? AND notify=0`).get(id, id))
      return { status: "suppressed", reason: "Use the original assignment ID" };
    if (final || deferred) {
      if (!deferred || !handoff || handoff.outcome !== null || !final || final.runId !== handoff.runId || attach)
        return { status: "suppressed", reason: "Check tracked_tasks and provide the current verified final" };
      // Closing the logical assignment and reserving its one report must commit together.
      db.prepare("UPDATE handoffs SET outcome=? WHERE id=?").run(final.outcome, id);
      db.prepare("UPDATE assignments SET state=?,updated=? WHERE id=?").run(final.outcome, now, id);
    }
    if (kind === "social" && !socialAllowed(db, now, settings(db), true)) return { status: "suppressed" };
    attach?.(id, now);
    db.prepare("INSERT INTO notifications(id,kind,content,created) VALUES (?,?,?,?)")
      .run(id, kind, content, now);
    return { status: "queued" };
  });
}

// One bridge drains this database. Keep the nonce stable across lost receipts
// and restarts. Discord enforces nonces only for a limited window.
export async function deliver(db: DatabaseSync, discord: Discord, clock = Date.now, probe?: () => Promise<void>,
                              attachments?: Attachments) {
  const profile = db.prepare("SELECT binding FROM profile WHERE id=1").get()!;
  const channel = JSON.parse(String(profile.binding))[2];
  const p = settings(db);
  const defer = (now: number) => quiet(now, p) && !active(db, now, !!probe);
  const start = clock();
  const rows = db.prepare(`SELECT id,kind,content,created,attempts FROM notifications
    WHERE sent IS NULL AND retry<=? AND (?=0 OR kind<>'task') ORDER BY rowid LIMIT 10`)
    .all(start, Number(defer(start)));
  let failed = false;
  for (const row of rows) {
    const id = String(row.id);
    const now = clock();
    if (row.kind === "task" && defer(now)) continue;
    if (row.kind === "social" && (now - Number(row.created) > socialLifetime || !socialAllowed(db, now, p, false))) {
      db.prepare("UPDATE notifications SET content=NULL,sent=? WHERE id=?").run(now, id);
      continue;
    }
    const nonce = createHash("sha256").update(JSON.stringify([channel, id])).digest("hex").slice(0, 24);
    const job = db.prepare(`SELECT count, COALESCE(confirmed,0) AS confirmed FROM file_jobs
      LEFT JOIN file_progress USING(id) WHERE id=?`).get(id);

    if (job) {
      let confirmed = Number(job.confirmed), sending = false;
      try {
        if (!attachments || !p.attachments) throw new Error();
        for (const batch of attachments.take(id, Number(job.count) - confirmed, now)) {
          const at = clock();
          if (defer(at)) break;
          if (batch.expires <= at) throw new Error();
          // Each message needs its own claim. A lost receipt must never replay a private upload.
          if (!db.prepare("UPDATE notifications SET sent=?,content=NULL WHERE id=? AND sent IS NULL")
            .run(at, id).changes) break;
          const batchNonce = confirmed === 0 ? nonce :
            createHash("sha256").update(JSON.stringify([channel, id, confirmed])).digest("hex").slice(0, 24);
          sending = true;
          const receipt = await discord.send(channel, {
            ...body(confirmed ? "" : String(row.content)), nonce: batchNonce, enforce_nonce: true,
          }, batch.files);
          if (!receipt.id) throw new Error();
          confirmed += batch.files.length;
          // Requeue only after the receipt, progress and remaining snapshots agree.
          transaction(db, () => {
            batch.clear();
            db.prepare("INSERT OR REPLACE INTO file_progress VALUES (?,?,NULL)").run(id, confirmed);
            if (confirmed === job.count)
              db.prepare("UPDATE notifications SET sent=?,receipt=? WHERE id=?").run(clock(), receipt.id, id);
            else db.prepare("UPDATE notifications SET sent=NULL WHERE id=?").run(id);
          });
          sending = false;
          if (confirmed < Number(job.count) && defer(clock())) break;
        }
      } catch (error) {
        const http = error as { status?: number; code?: number };
        const reason = error instanceof IntakeError ? error.message :
          http.status === 413 || http.code === 40005 ? "Discord rejected the upload size. Split or compress the remaining files." :
          http.status === 403 ? "Discord denied this upload. Check bot permissions." :
          sending ? "Unconfirmed upload. Check the DM before any new send." : "Snapshot unavailable. Check staging and expiry.";
        db.prepare("INSERT OR REPLACE INTO file_progress VALUES (?,?,?)").run(id, confirmed, reason);
        if (!sending) {
          db.prepare("UPDATE notifications SET sent=?,content=NULL WHERE id=?").run(clock(), id);
          db.prepare("UPDATE file_jobs SET status='unavailable' WHERE id=?").run(id);
        }
        attachments?.discard(id);
        failed = true;
      }
      continue;
    }
    try {
      const receipt = await discord.send(channel, { ...body(String(row.content)), nonce, enforce_nonce: true });
      if (!receipt.id) throw new Error("Missing receipt");
      db.prepare("UPDATE notifications SET sent=?,receipt=?,content=NULL WHERE id=?").run(clock(), receipt.id, id);
    } catch {
      failed = true;
      const retry = clock() + Math.min(300000, 5000 * 2 ** Number(row.attempts));
      db.prepare("UPDATE notifications SET attempts=attempts+1,retry=? WHERE id=?").run(retry, id);
    }
  }
  if (probe && defer(clock()) && db.prepare(`SELECT 1 FROM notifications
      WHERE kind='task' AND sent IS NULL AND retry<=?`).get(clock())) await probe();
  if (failed) throw new Error("Owner notification pending");
}
