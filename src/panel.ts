import { Routes, type REST } from "discord.js";
import { destination, type Manifest } from "./publish.js";
import type { Target } from "./provision.js";
import type { Ticket } from "./ledger.js";
import type { Machine } from "./routing.js";
import type { Question, T3 } from "./t3.js";

type API = Pick<REST, "get" | "post" | "patch">;
type Address = { name: string; channel: string; guild: string; hash: string };
export type Action = { message: string; channel: string; nonce: string; action: string; text?: string; dm?: "button" | "select" };

function threadUrl(environment: string, thread: string) {
  return "https://app.t3.codes/threads/" + encodeURIComponent(environment) + "/" + encodeURIComponent(thread);
}

const row = (components: object[]) => ({ type: 1, components });
const link = (url: string) => ({ type: 2, style: 5, label: "Open in T3", url });

export function choiceRow(t: Ticket, q: Question) {
  const prefix = "sq:" + t.nonce + ":";
  const options = q.options.map(o => o.label);
  if (!options.length || options.length > 25 || options.some(o => o.length > 100) ||
      new Set(options).size !== options.length) return null;
  const buttons = options.length <= 5 && options.every(label => label.length <= 80);
  return { mode: buttons ? "button" : "select", row: row(buttons
    ? options.map((label, i) => ({ type: 2, style: 1, label, custom_id: prefix + "pick-" + i }))
    : [{ type: 3, custom_id: prefix + "select", placeholder: "Choose an answer",
        options: options.map((label, i) => ({ label, value: String(i) })) }]) };
}

export function dmControls(t: Ticket, q: Question, environment?: string) {
  const choices = choiceRow(t, q);
  if (!choices) return;
  const url = environment && threadUrl(environment, t.threadId);
  return url && url.length <= 512 ? [choices.row, row([link(url)])] : [choices.row];
}

export function controls(t: Ticket, q: Question, url: string, coordinator: string) {
  const button = (label: string, id: string) =>
    ({ type: 2, style: 2, label, custom_id: "sq:" + t.nonce + ":" + id });
  const choices = choiceRow(t, q);
  if (q.options.length && !choices) return null;
  const components = choices ? [choices.row] : [];
  const actions: object[] = [];
  if (q.allowCustomAnswer) actions.push(button("Custom answer", "custom"));
  actions.push(button("Discuss with " + coordinator, "discuss"),
    link(url));
  components.push(row(actions));
  const details = q.options.filter(o => o.description && o.description !== o.label)
    .map(o => o.label + " — " + o.description);
  const content = ["**" + t.machine + " · T3 question**", q.question, ...details].join("\n");
  if (content.length > 2000 || url.length > 512) return null;
  return { content, allowed_mentions: { parse: [] }, flags: 4, components };
}

export class Panels {
  constructor(private rest: API, private target: Target, private manifest: Manifest,
              private machine: Machine, private t3: T3, private exclude?: string) {
    if (!Array.isArray(machine.questionChannels) || machine.questionChannels.some(name =>
        typeof name !== "string" || !manifest.routes[name]?.webhookId ||
        ![...Object.values(machine.projects ?? {}), ...Object.values(machine.threads ?? {})].includes(name))) {
      throw new Error("Unknown question destination");
    }
  }

  private async resolve(thread: string) {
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

  private async check(address: Address) {
    if (address.guild !== this.target.guildId || !this.machine.questionChannels?.includes(address.name)) {
      throw new Error("Question route disabled");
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
    const channel = this.manifest.routes[name]!.channelId;
    const address = { name, channel, guild: this.target.guildId, hash };
    const url = threadUrl(this.machine.environmentId, t.threadId);
    const payload = controls(t, q, url, (this.manifest.identities.coordinator || "coordinator").slice(0, 60));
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
    if (action.channel !== address.channel || action.nonce !== t.nonce || address.hash !== t.fingerprint ||
        await this.resolve(t.threadId) !== address.name) return false;
    await this.check(address);
    return true;
  }

  async close(t: Ticket, content: string) {
    const channel = await this.check(JSON.parse(t.panel!));
    try {
      await this.rest.patch(Routes.channelMessage(channel, t.messageId!), {
        body: { content, components: [], allowed_mentions: { parse: [] } },
      });
    } catch (error) {
      if ((error as { code?: number })?.code !== 10008) throw error;
    }
  }
}
