import type { DatabaseSync } from "node:sqlite";
import { isOwnerDM } from "./coordinator.js";
import type { Message, Owner } from "./discord.js";
import type { T3 } from "./t3.js";

const windowMs = 10 * 60000;

function remember(db: DatabaseSync, source: string, at: number, now: number) {
  if (!Number.isSafeInteger(at) || at > now || at <= now - windowMs) return;
  db.prepare(`INSERT INTO owner_activity VALUES(?,?) ON CONFLICT(source)
    DO UPDATE SET at=excluded.at WHERE excluded.at > owner_activity.at OR owner_activity.at>?`)
    .run(source, at, now);
}

export function noteDM(db: DatabaseSync, owner: Owner, event: Message & { id: string }, now = Date.now()) {
  if (!isOwnerDM(owner, event) || !/^\d{15,22}$/.test(event.id) ||
      !(event.type === 0 && !event.message_reference ||
        event.type === 19 && (event.message_reference?.type ?? 0) === 0 &&
        event.message_reference?.channel_id === owner.dmChannelId && !event.message_reference.guild_id)) return;
  // Use the gateway snowflake's creation time. Replays cannot extend activity.
  remember(db, "discord", Number(BigInt(event.id) >> 22n) + 1420070400000, now);
}

// Only approval cards in this exact channel can use this activity. Never
// store it as private Discord activity, even for the same owner.
export function noteGuildOwner(db: DatabaseSync, guild: string, channel: string, id: string, now = Date.now()) {
  if (!/^\d{15,22}$/.test(id)) return;
  db.prepare("DELETE FROM owner_activity WHERE source LIKE 'card:%' AND at<=?").run(now - windowMs);
  remember(db, "card:" + guild + ":" + channel, Number(BigInt(id) >> 22n) + 1420070400000, now);
}

export function cardActive(db: DatabaseSync, guild: string, channel: string, now = Date.now()) {
  return !!db.prepare("SELECT 1 FROM owner_activity WHERE source=? AND at>? AND at<=?")
    .get("card:" + guild + ":" + channel, now - windowMs, now);
}

export function active(db: DatabaseSync, now: number, includeT3: boolean) {
  return !!db.prepare(`SELECT 1 FROM owner_activity WHERE at>? AND at<=?
    AND (source='discord' OR (source='t3' AND ?=1))`).get(now - windowMs, now, Number(includeT3));
}

// Only query the private single-owner coordinator while a due report is held.
// Activity checks never run a model and never persist message text.
export function activityProbe(db: DatabaseSync, api: Pick<T3, "ownerActivity">,
                              thread: () => string | undefined, project: string, clock = Date.now) {
  let next = 0;
  return async () => {
    const now = clock();
    if (now < next || active(db, now, true)) return;
    const id = thread();
    if (!id) return;
    next = now + 15000;
    const at = await api.ownerActivity(id, project, now);
    if (at !== undefined && thread() === id) remember(db, "t3", at, clock());
  };
}
