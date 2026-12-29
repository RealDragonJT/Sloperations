import { Routes, type REST } from "discord.js";
import { destination, type Manifest } from "./publish.js";
import type { Target } from "./provision.js";
import type { Ticket } from "./ledger.js";
import type { Forums } from "./forums.js";
import { safe } from "./routing.js";
import type { Machine } from "./routing.js";
import type { Question, T3 } from "./t3.js";

type API = Pick<REST, "get" | "post" | "patch">;
type Address = { name: string; channel: string; guild: string; hash: string; thread?: string };
export type Action = { message: string; channel: string; nonce: string; action: string; text?: string };

export function controls(t: Ticket, q: Question, url: string, coordinator: string) {
  const prefix = "sq:" + t.nonce + ":";
  const button = (label: string, id: string, style = 2) =>
    ({ type: 2, style, label, custom_id: prefix + id });
  const row = (components: object[]) => ({ type: 1, components });
  const options = q.options.map(o => o.label);
  if (options.length > 25 || options.some(o => o.length > 100) ||
      new Set(options).size !== options.length) return null;
  const components = [];
  const choices = options.length <= 5 && options.every(label => label.length <= 80);
  if (options.length) {
    components.push(row(choices
      ? options.map((label, i) => button(label, "pick-" + i, 1))
      : [{ type: 3, custom_id: prefix + "select", placeholder: "Choose an answer",
          options: options.map((label, i) => ({ label, value: String(i) })) }]));
  }
  const actions: object[] = [];
  if (q.allowCustomAnswer) actions.push(button("Custom answer", "custom"));
  if (coordinator) actions.push(button("Discuss with " + coordinator, "discuss"));
  actions.push({ type: 2, style: 5, label: "Open in T3", url });
  components.push(row(actions));
  const details = q.options.filter(o => o.description && o.description !== o.label)
    .map(o => o.label + " — " + o.description);
  const content = ["**" + t.machine + " · T3 question**", q.question, ...details].join("\n");
  if (safe(content) !== content || content.length > 2000 || url.length > 512) return null;
  return { content, allowed_mentions: { parse: [] }, flags: 4, components };
}

export class Panels {
  constructor(private rest: API, private target: Target, private manifest: Manifest,
              private machine: Machine, private t3: T3, private exclude?: string, private forums?: Forums) {
    if (!Array.isArray(machine.questionChannels) || machine.questionChannels.some(name =>
        typeof name !== "string" || !manifest.routes[name]?.webhookId ||
        !manifest.routes[name]?.forum && ![...Object.values(machine.projects ?? {}), ...Object.values(machine.threads ?? {})].includes(name))) {
      throw new Error("Unknown question destination");
    }
  }

  inForums() { return !!this.forums; }

  private async resolve(thread: string) {
    if (this.forums) return this.forums.address(thread)?.name;
    const { threads, projects } = this.machine;
    if (threads && Object.hasOwn(threads, thread)) return threads[thread];
    let cursor: number | undefined;
    do {
      const page = await this.t3.threads(["running", "waiting", "starting", "queued", "preparing"], cursor);
      const found = page.threads.find(r => r.thread === thread);
      if (found) return found.project !== this.exclude && projects && Object.hasOwn(projects, found.project)
        ? projects[found.project] : undefined;
      cursor = page.next ?? undefined;
    } while (cursor !== undefined);
  }

  private async check(address: Address, closing = false) {
    if (address.guild !== this.target.guildId || !this.machine.questionChannels?.includes(address.name)) {
      throw new Error("Question route disabled");
    }
    if (address.thread) {
      if (!this.forums) throw new Error("Forum unavailable");
      await this.forums.verify(address.thread, address.name, address.channel, closing);
      return address.channel;
    }
    const route = await destination(this.rest, this.target, this.manifest, address.name);
    if (route.id !== address.channel) throw new Error("Question channel changed");
    return route.id;
  }

  link(t: Ticket) {
    const a: Address = JSON.parse(t.panel!);
    if (a.guild !== this.target.guildId || !t.messageId) return;
    return "https://discord.com/channels/" + a.guild + "/" + a.channel + "/" + t.messageId;
  }

  async prepare(t: Ticket, q: Question, hash: string) {
    const name = await this.resolve(t.threadId);
    if (!name || !this.machine.questionChannels?.includes(name)) return;
    const channel = this.forums?.address(t.threadId)?.post ?? this.manifest.routes[name]!.channelId;
    const address = { name, channel, guild: this.target.guildId, hash, thread: this.forums && t.threadId };
    const url = "https://app.t3.codes/threads/" + encodeURIComponent(this.machine.environmentId) +
      "/" + encodeURIComponent(t.threadId);
    const payload = controls(t, q, url, this.forums ? "" : (this.manifest.identities.coordinator || "coordinator").slice(0, 60));
    if (!payload) return;
    return { panel: JSON.stringify(address), payload };
  }

  async post(t: Ticket, data: NonNullable<Awaited<ReturnType<Panels["prepare"]>>>) {
    const channel = await this.check(JSON.parse(data.panel));
    const receipt = await this.rest.post(Routes.channelMessages(channel), { body: {
      ...data.payload, nonce: t.nonce, enforce_nonce: true,
    } }) as { id: string; author: { id: string }; channel_id: string };
    if (!/^\d{15,22}$/.test(receipt.id) || receipt.author.id !== this.target.botId ||
        receipt.channel_id !== channel) throw new Error("Invalid question receipt");
    return receipt.id;
  }

  async authorize(t: Ticket, action: Action) {
    const address: Address = JSON.parse(t.panel!);
    if (address.thread && (action.action === "discuss" || address.thread !== t.threadId)) return false;
    if (action.channel !== address.channel || action.nonce !== t.nonce || address.hash !== t.fingerprint ||
        await this.resolve(t.threadId) !== address.name) return false;
    await this.check(address);
    return true;
  }

  async close(t: Ticket, content: string) {
    const channel = await this.check(JSON.parse(t.panel!), true);
    try {
      await this.rest.patch(Routes.channelMessage(channel, t.messageId!), {
        body: { content, components: [], allowed_mentions: { parse: [] } },
      });
    } catch (error) {
      if ((error as { code?: number })?.code !== 10008) throw error;
    }
  }
}
