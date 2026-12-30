import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { allowed, available } from "./access.js";
import type { Attachments } from "./attachments.js";
import { attached } from "./discord.js";
import type { GuildEvent } from "./guild.js";
import { transaction } from "./handoffs.js";
import type { Received } from "./intake.js";
import { label } from "./media.js";

const day = 86400000;

// Which server messages carry files. Nothing is downloaded until the coordinator asks for it.
export const sharedTables = `
  CREATE TABLE IF NOT EXISTS guild_shared (
    message TEXT PRIMARY KEY, guild TEXT NOT NULL, channel TEXT NOT NULL, user TEXT NOT NULL, name TEXT NOT NULL,
    text TEXT NOT NULL, types TEXT NOT NULL, addressed INTEGER NOT NULL, posted INTEGER NOT NULL, seen INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS guild_fetches (message TEXT PRIMARY KEY, at INTEGER NOT NULL, result TEXT, given INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS guild_lookups (
    message TEXT NOT NULL, channel TEXT NOT NULL, at INTEGER NOT NULL, error TEXT, PRIMARY KEY (message, channel)
  );
`;

export type Shared = { message: string; guild: string; channel: string; user: string; name: string; text: string; types: string; posted: number };
export type Fetched = { files?: Received[]; note?: string; unavailable?: string[]; error?: string };

// When Discord created something, read from its ID. A message can arrive long after it was sent.
export const created = (id: string) => Number((BigInt(id) >> 22n) + 1420070400000n);

// Only for a message that passed the wake gate, one that such a message replies to, or one the owner asked for.
export function noteFiles(db: DatabaseSync, event: GuildEvent, name: string, addressed: boolean, seen = created(event.id)) {
  const files = attached(event);
  if (files.length) db.prepare(`INSERT INTO guild_shared VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(message) DO UPDATE SET seen=max(seen,excluded.seen)`)
    .run(event.id, event.guild_id!, event.channel_id, event.author.id, name, event.content.slice(0, 200).replace(/[\uD800-\uDBFF]$/, ""),
      JSON.stringify(files.map(file => label(file).type)), Number(addressed), created(event.id), seen);
}

// A reply keeps the files of a known message available for a day from then. Returns its sender and how many it has.
export function extendFiles(db: DatabaseSync, message: string, reply: GuildEvent) {
  const row = db.prepare("UPDATE guild_shared SET seen=max(seen,?) WHERE message=? AND guild=? AND channel=? RETURNING user,types")
    .get(created(reply.id), message, reply.guild_id!, reply.channel_id);
  return row && { from: String(row.user), files: JSON.parse(String(row.types)).length as number };
}

export function sweepFiles(db: DatabaseSync, guild: string | null = null) {
  db.prepare("DELETE FROM guild_shared WHERE seen<? OR guild=?").run(Date.now() - day, guild);
  db.exec("DELETE FROM guild_fetches WHERE message NOT IN (SELECT message FROM guild_shared)");
  db.prepare("DELETE FROM guild_lookups WHERE at<?").run(Date.now() - day);
}

// A server turn sees only its own channel. Anything from before the server was last turned off stays closed.
const open = `FROM guild_shared AS file JOIN guilds USING(guild) WHERE ${available} AND seen>?
  AND NOT EXISTS (SELECT 1 FROM guild_offs AS off WHERE off.guild=file.guild AND off.at>=posted)`;
const inTurn = ` AND NOT EXISTS (SELECT 1 FROM guild_turn AS turn WHERE turn.guild<>file.guild OR turn.channel<>file.channel)`;

// The sender needs media access now, and no revoke since posting. Nobody needs wake access for this.
const trusted = (db: DatabaseSync, file: Shared) => allowed(db, file.guild, file.user, "media") &&
  !db.prepare("SELECT 1 FROM guild_revokes WHERE guild=? AND user=? AND at>=?").get(file.guild, file.user, file.posted);

const missing = "No files from a person under that message ID in this channel in the last day, or server chat is off.";

export function findFiles(db: DatabaseSync, message: string, scoped: boolean): Shared | string {
  const file = db.prepare(`SELECT file.* ${open}${scoped ? inTurn : ""} AND message=?`).get(Date.now() - day, message) as Shared | undefined;
  if (!file) return missing;
  return trusted(db, file) ? file : "Its sender needs media access here. After a revoke they also need to post the file again.";
}

export function listFiles(db: DatabaseSync) {
  return (db.prepare(`SELECT file.* ${open}${inTurn} ORDER BY posted DESC,message DESC`).all(Date.now() - day) as Shared[])
    .filter(file => trusted(db, file)).slice(0, 10)
    .map(({ message, channel, user, name, text, types, posted }) =>
      ({ message, channel, from: { id: user, name }, text, files: JSON.parse(types), posted: new Date(posted).toISOString() }));
}

// The tool process has no Discord access. It asks the bridge, which looks the message up again.
// A finished result goes to every call that waited for it, or else to the next one. Asking again after that retries whatever failed.
// Outside a server turn, the owner can also name the channel of a message that isn't on record. The bridge looks it up first.
export async function fetchFiles(db: DatabaseSync, files: Pick<Attachments, "usable">, message: string, channel?: string, wait = 45000) {
  let asked = false, started = false; // The lookup and the download, by this call.
  const look = () => transaction(db, (): Fetched | undefined => {
    const file = findFiles(db, message, true);
    if (file === missing && !started && !db.prepare("SELECT 1 FROM guild_turn").get()) {
      if (!channel) return { error: missing + " If the owner asked for it, add its channel ID to look it up on Discord." };
      if (!asked) {
        asked = true;
        db.prepare("INSERT OR REPLACE INTO guild_lookups VALUES (?,?,?,NULL)").run(message, channel, Date.now());
        return;
      }
      const lookup = db.prepare("SELECT error FROM guild_lookups WHERE message=? AND channel=?").get(message, channel);
      if (lookup) return lookup.error === null ? undefined : { error: String(lookup.error) };
    }
    if (typeof file === "string") return { error: file };
    const row = db.prepare("SELECT result,given FROM guild_fetches WHERE message=?").get(message);
    if (!row && started) return { error: "The download was cancelled. Try again." };
    const first = !started;
    started = true;
    if (row && row.result === null) return; // On its way.
    const done = row && JSON.parse(String(row.result)) as Fetched;
    if (done && (!first || !row.given || (!done.error && !done.unavailable)) && (done.files ?? []).every(f => files.usable(f.token))) {
      db.prepare("UPDATE guild_fetches SET given=1 WHERE message=?").run(message);
      return done;
    }
    db.prepare("INSERT OR REPLACE INTO guild_fetches VALUES (?,?,NULL,0)").run(message, Date.now());
  });
  for (const end = Date.now() + wait; Date.now() < end; await sleep(200)) {
    const got = look();
    if (got) return got;
  }
  return { status: "Still downloading. Call again the same way." };
}
