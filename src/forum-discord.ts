import { Routes, type REST } from "discord.js";
import type { Manifest } from "./publish.js";
import { verifyChannel, verifyHook, type Target } from "./provision.js";
import type { Message } from "./discord.js";
import { display, type Part } from "./forum-format.js";

export type Post = { id: string; name: string; guild_id: string; parent_id: string; type: number;
  last_message_id?: string; thread_metadata: { archived: boolean; locked: boolean } };
export type Incoming = Message & { id: string; components?: { id: number; content?: string }[] };
type API = Pick<REST, "get" | "post" | "patch">;
type Channel = Parameters<typeof verifyChannel>[0];
type Guild = { id: string; owner_id: string; roles?: { id: string; managed: boolean; permissions?: string; tags?: { bot_id?: string } }[] };
const valid = (id: string) => /^\d{15,22}$/.test(id);

export async function privateForum(api: Pick<REST, "get">, target: Target, id: string, name: string) {
  if (!valid(id)) throw new Error("Invalid forum");
  const guild = await api.get(Routes.guild(target.guildId)) as Guild;
  if (guild.id !== target.guildId || guild.owner_id !== target.ownerId ||
      guild.roles?.some(r => (BigInt(r.permissions ?? "0") & 8n) && r.tags?.bot_id !== target.botId)) throw new Error("Server changed");
  const channel = await api.get(Routes.channel(id)) as Channel;
  if (channel.id !== id || !channel.parent_id) throw new Error("Forum changed");
  // Discord also creates a view grant for the bot's own managed integration role.
  const rules = channel.permission_overwrites.filter(o => !(o.type === 0 && o.allow === "1024" && o.deny === "0" &&
    guild.roles?.some(r => r.id === o.id && r.managed && r.tags?.bot_id === target.botId)));
  verifyChannel({ ...channel, permission_overwrites: rules }, target, name, channel.parent_id, true);
}

export class ForumDiscord {
  constructor(private api: API, readonly target: Target, readonly manifest: Manifest) {
    if (target.guildId !== manifest.guildId || target.botId !== manifest.botId ||
        target.ownerId !== manifest.ownerId) throw new Error("Foreign forum manifest");
  }

  async check(name: string, post?: string) {
    const route = this.manifest.routes[name];
    if (!route?.forum || !route.webhookId || !valid(route.webhookId)) throw new Error("Missing forum");
    await privateForum(this.api, this.target, route.channelId, name);
    if (post) {
      if (!valid(post)) throw new Error("Invalid post");
      const thread = await this.api.get(Routes.channel(post)) as Post;
      if (thread.id !== post || thread.type !== 11 || thread.guild_id !== this.target.guildId ||
          thread.parent_id !== route.channelId || thread.thread_metadata.locked) throw new Error("Post changed");
    }
    return route.channelId;
  }

  async active() {
    const result = await this.api.get(Routes.guildActiveThreads(this.target.guildId)) as { threads: Post[] };
    return new Map(result.threads.map(t => [t.id, t]));
  }

  async update(name: string, post: string, title: string, archived: boolean) {
    await this.check(name, post);
    const result = await this.api.patch(Routes.channel(post), { body: { name: title, archived } }) as Post;
    if (result.id !== post || result.thread_metadata.archived !== archived) throw new Error("Post update failed");
  }

  async history(post: string, after: string) {
    const items = await this.api.get(Routes.channelMessages(post), {
      query: new URLSearchParams({ after, limit: "100" }),
    }) as Incoming[];
    if (!items.every(m => valid(m.id) && m.channel_id === post && BigInt(m.id) > BigInt(after))) {
      throw new Error("Bad Discord page");
    }
    return items.sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
  }

  async start(name: string, title: string, url: string, active: Map<string, Post>) {
    const channel = await this.check(name);
    const content = "[Open in T3](" + url + ")";
    // Recover a starter whose webhook receipt was lost. A title alone is never an identity.
    for (const t of active.values()) {
      if (t.parent_id !== channel || t.name !== title) continue;
      const starter = await this.api.get(Routes.channelMessage(t.id, t.id)) as Incoming;
      if (starter.channel_id === t.id && starter.webhook_id === this.manifest.routes[name]!.webhookId &&
          starter.components?.[0]?.content === content) return t.id;
    }
    return this.write(name, "system", { components: [display(content)] }, { title });
  }

  async write(name: string, who: string, part: Part,
              dest: { title: string } | { post: string; message?: string; marker: number }) {
    const post = "post" in dest ? dest.post : undefined;
    const message = "message" in dest ? dest.message : undefined;
    const channel = await this.check(name, post);
    const id = this.manifest.routes[name]!.webhookId!;
    const hook = await this.api.get(Routes.webhook(id)) as Parameters<typeof verifyHook>[0] & { token: string };
    verifyHook(hook, this.target, channel);
    if (hook.id !== id || !/^[\w.-]+$/.test(hook.token ?? "") || (message && !valid(message))) {
      throw new Error("Forum webhook changed");
    }
    const query = new URLSearchParams({ wait: "true", with_components: "true" });
    if (post) query.set("thread_id", post);
    const username = this.manifest.identities[who] ?? (who === "owner" ? "Owner · T3" :
      this.manifest.identities.agent ?? "Sloperations");
    const avatar_url = this.manifest.avatars?.[who];
    const files = "files" in part ? part.files : undefined;
    const components = "components" in part ? part.components.map((c, i) =>
      i === 0 && "marker" in dest ? { ...c, id: dest.marker } : c) : undefined;
    const body = { allowed_mentions: { parse: [] }, components,
      ...(!message ? { username, avatar_url, flags: 4096 | (components ? 32768 : 0) } : {}),
      ...("title" in dest ? { thread_name: dest.title } : {}) };
    const receipt = await (message
      ? this.api.patch(Routes.webhookMessage(id, hook.token, message), { auth: false, query, body })
      : this.api.post(Routes.webhook(id, hook.token), { auth: false, query, body, files })) as Incoming;
    if (!valid(receipt.id) || receipt.webhook_id !== id || receipt.channel_id !== (post ?? receipt.id) ||
        (message && receipt.id !== message) || (components && !receipt.components?.length)) {
      throw new Error("Unconfirmed forum delivery");
    }
    return receipt.id;
  }
}
