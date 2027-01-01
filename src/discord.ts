import type { Question } from "./t3.js";
import type { Attachment, Upload } from "./media.js";

export type Owner = { userId: string; dmChannelId: string };
export type Body = {
  content: string;
  allowed_mentions: { parse: never[] };
  flags: 4;
  components?: { type: number; components: object[] }[];
};
export type Discord = {
  send(channelId: string, body: Body & { nonce: string; enforce_nonce: true }, files?: Upload[]):
    Promise<{ id: string; content: string }>;
  edit(channelId: string, messageId: string, body: Body): Promise<void>;
};

export type QuestionDiscord = Discord & {
  remove(channelId: string, messageId: string): Promise<void>;
};

// Only accept original MESSAGE_CREATE events from an authenticated gateway.
export type Message = {
  attachments?: Attachment[];
  type: number;
  flags?: number;
  channel_id: string;
  guild_id?: string;
  webhook_id?: string;
  author: { id: string; bot?: boolean };
  message_reference?: { type?: number; message_id?: string; channel_id?: string; guild_id?: string };
  message_snapshots?: { message?: { attachments?: Attachment[] } }[];
  content: string;
};

// Forwarded files keep the CDN path of the channel they came from.
export function attached(event: Message): Attachment[] {
  const own = (Array.isArray(event.attachments) ? event.attachments : []).map(a => ({ ...a, origin: event.channel_id }));
  const ref = event.message_reference;
  if (ref?.type !== 1 || !Array.isArray(event.message_snapshots)) return own;
  return own.concat(event.message_snapshots.flatMap(s => Array.isArray(s?.message?.attachments) ? s.message.attachments : [])
    .map(a => ({ ...a, origin: String(ref.channel_id) })));
}

// Discord sets this flag on a note recorded in its app. An uploaded file has no flag, and a
// forward keeps the original's flag in its snapshot. Names and message text prove nothing.
export function voiceNote(event: Message) {
  const files = Array.isArray(event.attachments) ? event.attachments : [];
  return !!((event.flags ?? 0) & 8192) && (event.message_reference?.type ?? 0) === 0 && !event.message_snapshots?.length &&
    !event.content && files.length === 1 && /^audio\//i.test(String(files[0]?.content_type ?? ""));
}

export function ownerReply(owner: Owner, event: Message) {
  const ref = event.message_reference;
  if (event.type !== 19 || event.guild_id || event.webhook_id || event.author.bot ||
      event.author.id !== owner.userId || event.channel_id !== owner.dmChannelId ||
      !ref?.message_id || ref.guild_id || (ref.type ?? 0) !== 0 ||
      (ref.channel_id && ref.channel_id !== owner.dmChannelId) ||
      !event.content.trim() || event.content.length > 2000) return null;
  return { messageId: ref.message_id, text: event.content.trim() };
}

export function body(content: string): Body {
  // Disable mentions and link embeds even for text supplied by an agent.
  return { content, allowed_mentions: { parse: [] }, flags: 4 };
}

export function prompt(machine: string, q: Question, interactive = false) {
  const choices = q.options.map((option, i) =>
    (i + 1) + ". " + option.label + (option.description && option.description !== option.label
      ? " — " + option.description : ""));
  const instruction = choices.length === 0 ? "Reply directly with your answer."
    : q.allowCustomAnswer ? "Reply with a choice number or your own answer."
    : "Reply with a choice number.";
  const lines = [machine + " · T3 question", q.question, ...choices, ""];
  if (interactive) {
    const hint = "Choose below or use Reply with a number" + (q.allowCustomAnswer ? " or your own answer." : ".");
    const content = [...lines, hint].join("\n");
    if (content.length <= 2000) return content;
  }
  const content = [...lines, instruction].join("\n");
  return content.length <= 2000 ? content : null;
}

export function answer(q: Question, text: string) {
  if (q.options.length && /^[0-9]+$/.test(text)) {
    const choice = q.options[Number(text) - 1];
    if (choice) return choice.label;
  }
  return q.allowCustomAnswer ? text : null;
}
