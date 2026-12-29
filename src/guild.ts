import type { Message } from "./discord.js";

// Offline only. The live bridge does not import this file, and this file loads
// nothing from the bridge. It never sees the owner DM, its stores or its tools.
type User = { id: string; username?: string; global_name?: string | null; bot?: boolean };
export type GuildEvent = Omit<Message, "author"> & {
  id: string;
  author: User;
  member?: { nick?: string | null };
  referenced_message?: GuildEvent | null;
};
type Line = {
  id: string;
  speaker: { id: string; name: string; kind: "human" | "bot" | "you" };
  replyTo?: string;
  text: string;
};
export type Turn = { instruction: string; you: string; current: Line; parent?: Line; recent: Line[] };
export type Tools = { no_reply: () => void };
export type Reply = {
  content: string;
  allowed_mentions: { parse: never[] };
  message_reference: { guild_id: string; channel_id: string; message_id: string };
  flags: 4;
};

export const instruction = "You are in a public server chat with people and other bots. Read the room and reply " +
  "only when you have something worth saying. Otherwise call no_reply.";
const cut = (text: string, max: number) => text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");

export class Guild {
  private rooms: Map<string, { recent: Line[]; queue: Promise<unknown> }>;
  private seen = new Set<string>();

  constructor(private config: { botId: string; guildId: string; channels: string[] },
              private think: (turn: Turn, tools: Tools) => Promise<string>,
              private post: (channel: string, reply: Reply) => Promise<GuildEvent>) {
    this.rooms = new Map(config.channels.map(id => [id, { recent: [], queue: Promise.resolve() }]));
  }

  async receive(event: GuildEvent): Promise<"ignored" | "replied" | "silent" | "failed"> {
    const { botId, guildId } = this.config;
    const room = this.rooms.get(event.channel_id);
    if (!room || event.guild_id !== guildId || (event.type !== 0 && event.type !== 19) ||
        !event.content.trim() || !this.hear(room.recent, event) || event.author.id === botId) return "ignored";

    // One turn at a time per channel. Never retry, since a lost receipt could become a second reply.
    const result = room.queue.then(async () => {
      const parent = event.type === 19 ? event.referenced_message : undefined;
      const recent = room.recent.filter(line => line.id !== event.id && line.id !== parent?.id);
      let quiet = false;
      const text = (await this.think({ instruction, you: botId, current: this.line(event, 2000),
        parent: parent ? this.line(parent) : undefined, recent }, { no_reply: () => { quiet = true; } })).trim();
      if (quiet || !text) return "silent" as const;
      this.hear(room.recent, await this.post(event.channel_id, {
        content: cut(text, 2000), allowed_mentions: { parse: [] }, flags: 4,
        message_reference: { guild_id: guildId, channel_id: event.channel_id, message_id: event.id },
      }));
      return "replied" as const;
    }).catch(() => "failed" as const);
    room.queue = result;
    return result;
  }

  private hear(recent: Line[], event: GuildEvent) {
    if (this.seen.has(event.id)) return false;
    this.seen.add(event.id);
    if (this.seen.size > 1000) this.seen.delete(this.seen.values().next().value!);
    recent.push(this.line(event));
    if (recent.length > 12) recent.shift();
    return true;
  }

  // Identity is always the ID. Names are only labels and anyone can copy one.
  private line(event: GuildEvent, max = 500): Line {
    const { id, username, global_name, bot } = event.author;
    return {
      id: event.id,
      speaker: { id, name: cut(event.member?.nick || global_name || username || "unknown", 80),
        kind: id === this.config.botId ? "you" : bot || event.webhook_id ? "bot" : "human" },
      ...(event.type === 19 && event.message_reference?.message_id
        ? { replyTo: event.message_reference.message_id } : {}),
      text: cut(event.content, max),
    };
  }
}
