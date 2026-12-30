import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { allowed } from "./access.js";
import { transaction } from "./handoffs.js";
import { sensitive } from "./media.js";

export const choice = z.union([
  z.literal("yes_no"),
  z.object({ mode: z.enum(["buttons", "dropdown"]),
    options: z.array(z.string().trim().min(1).max(80)).min(2).max(25) })
    .refine(c => new Set(c.options).size === c.options.length && !c.options.some(s => sensitive(s))),
]);
export type Choice = z.infer<typeof choice>;

export const choiceTables = `
  CREATE TABLE IF NOT EXISTS chat_choices (
    id TEXT PRIMARY KEY, token TEXT UNIQUE, guild TEXT, channel TEXT, message TEXT,
    question TEXT, choices TEXT, created INTEGER
  );
  CREATE TABLE IF NOT EXISTS dm_inputs (turn TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS dm_replies (id TEXT PRIMARY KEY, turn TEXT);
  CREATE INDEX IF NOT EXISTS dm_by_turn ON dm_replies(turn);
`;

export function ask(db: DatabaseSync, id: string, question: string, value: Choice, guild: string | null = null) {
  if (!question.trim()) throw new Error("Include the question in the message.");
  const spec = value === "yes_no" ? { mode: "buttons", options: ["Yes", "No"] } : value;
  db.prepare("INSERT OR REPLACE INTO chat_choices VALUES (?,?,?,NULL,NULL,?,?,?)")
    .run(id, randomUUID(), guild, question, JSON.stringify(spec), Date.now());
}

export function controls(db: DatabaseSync, id: string) {
  const row = db.prepare("SELECT token,choices FROM chat_choices WHERE id=?").get(id);
  if (!row) return {};
  const { mode, options } = JSON.parse(String(row.choices)) as Exclude<Choice, string>;
  const key = "chat:" + row.token;
  if (mode === "dropdown") return { components: [{ type: 1, components: [{
    type: 3, custom_id: key, min_values: 1, max_values: 1,
    options: options.map((label, i) => ({ label, value: String(i) })),
  }] }] };
  const buttons = options.map((label, i) => ({ type: 2, style: 2, label, custom_id: key + ":" + i }));
  const components = [];
  for (let i = 0; i < buttons.length; i += 5) components.push({ type: 1, components: buttons.slice(i, i + 5) });
  return { components };
}

export function posted(db: DatabaseSync, id: string, channel: string, message: string) {
  db.prepare("UPDATE chat_choices SET channel=?,message=? WHERE id=?").run(channel, message, id);
}

type Click = {
  customId: string; channelId: string; guildId: string | null; values?: string[];
  id: string; message: { id: string; author: { id: string } }; user: { id: string; bot: boolean; username: string };
};

// Consume a single delivered question. Nothing here can submit a T3 answer or a permission decision.
export function select(db: DatabaseSync, click: Click) {
  const match = /^chat:([\da-f-]+)(?::(\d+))?$/.exec(click.customId);
  if (!match || click.user.bot) return;
  return transaction(db, () => {
    const { guildId, channelId, message, user, values } = click;
    const [, owner, dm, bot ] = JSON.parse(String(db.prepare("SELECT binding FROM profile WHERE id=1").get()!.binding));
    if (message.author.id !== bot || (guildId ? !allowed(db, guildId, user.id, "wake")
        : user.id !== owner || channelId !== dm)) return;
    const row = db.prepare(`SELECT * FROM chat_choices WHERE token=? AND guild IS ? AND channel=?
      AND message=? AND created>?`).get(match[1]!, guildId, channelId, message.id, Date.now() - 86400000);
    if (!row) return;
    const { options, mode } = JSON.parse(String(row.choices)) as Exclude<Choice, string>;
    if (mode === "dropdown" ? match[2] !== undefined || values?.length !== 1 : values || !match[2]) return;
    const index = match[2] ?? values![0]!;
    if (!/^(0|[1-9]\d?)$/.test(index) || !options[Number(index)]) return;
    db.prepare("DELETE FROM chat_choices WHERE token=?").run(match[1]!);
    return { id: guildId ? message.id : click.id, channel_id: channelId, guild_id: guildId ?? undefined,
      author: { id: user.id, username: user.username }, type: 0, mentions: [{ id: bot }],
      content: "Conversation choice only. No permissions or T3 decisions granted. " +
        JSON.stringify({ actor: user.id, selection: options[Number(index)], question: row.question }) };
  });
}
