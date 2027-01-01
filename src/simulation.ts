import { T3, type Call, type Input, type Topic } from "./t3.js";
import type { Body, Discord, Message } from "./discord.js";

export const owner = { userId: "owner", dmChannelId: "dm" };

export function reply(messageId: string, content: string): Message {
  return {
    type: 19, author: { id: owner.userId }, channel_id: owner.dmChannelId,
    message_reference: { message_id: messageId }, content,
  };
}

export class Inbox implements Discord {
  messages = new Map<string, Body>();
  nonces = new Map<string, string>();
  loseReceipt = false;
  failEdit = false;

  async send(channel: string, payload: Body & { nonce: string; enforce_nonce: true }) {
    if (channel !== owner.dmChannelId) throw new Error("Unexpected destination");
    const id = this.nonces.get(payload.nonce) ?? String(this.nonces.size + 1);
    if (!this.messages.has(id)) this.messages.set(id, payload);
    this.nonces.set(payload.nonce, id);
    if (this.loseReceipt) throw new Error("Missing Discord receipt");
    return { id, content: this.messages.get(id)!.content };
  }

  async remove(channel: string, id: string) {
    if (channel !== owner.dmChannelId) throw new Error("Unexpected destination");
    if (!this.messages.delete(id)) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
  }

  async edit(channel: string, id: string, payload: Body) {
    if (this.failEdit || channel !== owner.dmChannelId || !this.messages.has(id)) {
      throw new Error("Could not edit message");
    }
    this.messages.set(id, payload);
  }
}

export const ticket: Input = { threadId: "thread-1", requestId: "request-1", kind: "user_input" };
export const question = {
  id: "format", header: "Export", question: "Which format should the report use?",
  options: [{ label: "CSV", description: "" }, { label: "JSON", description: "" }],
};

export class Machine {
  streams: Record<Topic, Input[]> = { "thread.needs_input": [], "thread.input_resolved": [] };
  questions: unknown[] = [question];
  pending = new Set<string>();
  answers: object[] = [];
  loseReceipt = false;
  truncated = false;
  calls: object[] = [];

  constructor(private readonly questionAgeMs = 0) {}

  ask(input = ticket, occurredAt = new Date(Date.now() - this.questionAgeMs).toISOString()) {
    this.pending.add(input.requestId);
    this.streams["thread.needs_input"].push({ ...input, occurredAt });
  }

  resolve(input = ticket) {
    this.pending.delete(input.requestId);
    this.streams["thread.input_resolved"].push(input);
  }

  call: Call = async (method, params) => {
    this.calls.push(params);
    if (method === "events/poll") {
      const { name, cursor } = params as { name: Topic; cursor: string | null };
      const log = this.streams[name];
      const start = cursor === null ? log.length : Number(cursor);
      const events = log.slice(start).map(data => ({ data: { ...data, type: name } }));
      return { cursor: String(log.length), events, truncated: this.truncated, hasMore: false };
    }
    const { name, arguments: args } = params as {
      name: string; arguments: { action: string; threadId: string; requestId?: string; answers?: object };
    };
    if (name !== "t3_pending_request" || args.threadId !== ticket.threadId) {
      throw new Error("Unexpected tool or thread");
    }
    if (args.action === "list") return { requestIds: [...this.pending] };
    if (!args.requestId || !this.pending.has(args.requestId)) throw new Error("Request no longer pending");
    if (args.action === "read") return { requestId: args.requestId, questions: this.questions };
    if (args.action !== "respond" || !args.answers) throw new Error("Invalid action");
    this.answers.push(args.answers);
    this.resolve({ ...ticket, requestId: args.requestId });
    if (this.loseReceipt) throw new Error("Missing T3 receipt");
    return { sequence: 1 };
  };

  t3 = new T3(this.call);
}
