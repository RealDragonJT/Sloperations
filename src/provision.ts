import { Routes } from "discord.js";

type Overwrite = { id: string; type: number; allow: string; deny: string };
type Channel = {
  id: string; guild_id: string; type: number; name: string;
  parent_id?: string | null; permission_overwrites: Overwrite[];
};
type Hook = { id: string; guild_id: string; channel_id: string; name: string; type: number; user?: { id: string } };

export type Target = { guildId: string; ownerId: string; botId: string };
export type Layout = {
  guildId: string;
  guildName: string;
  nickname?: string;
  coordinator: string;
  projects: string[];
  identities: Record<string, string>;
  avatars?: Record<string, string>;
};
export type API = {
  get(route: `/${string}`): Promise<unknown>;
  post(route: `/${string}`, body: object): Promise<unknown>;
  patch(route: `/${string}`, body: object): Promise<unknown>;
};

export class SetupError extends Error {}

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new SetupError(message);
}

function validId(id: unknown): id is string {
  return typeof id === "string" && /^\d{15,22}$/.test(id);
}

function unique<T>(matches: T[]) {
  check(matches.length <= 1, "Ambiguous resource. Resolve duplicate names before setup.");
  return matches[0];
}

function sections(layout: Layout) {
  check(typeof layout.coordinator === "string" && /^[a-zA-Z0-9-]{1,24}$/.test(layout.coordinator),
    "Invalid coordinator label.");
  check(Array.isArray(layout.projects) && layout.projects.length <= 49 &&
    layout.projects.every(p => typeof p === "string" && /^[a-z0-9][a-z0-9-]{0,79}$/.test(p)),
    "Use explicit project slugs.");
  check(layout.nickname === undefined ||
    (typeof layout.nickname === "string" && layout.nickname.trim() && layout.nickname.length <= 32),
    "Invalid nickname.");
  check(layout.identities && typeof layout.identities === "object" && !Array.isArray(layout.identities) &&
    Object.values(layout.identities).every(v => typeof v === "string" && v.trim() && v.length <= 80),
    "Invalid webhook display names.");
  check(layout.avatars === undefined || (layout.avatars && typeof layout.avatars === "object" &&
    !Array.isArray(layout.avatars) && Object.values(layout.avatars).every(v => typeof v === "string" &&
      URL.canParse(v) && new URL(v).protocol === "https:")), "Invalid webhook avatars.");
  const groups = [
    { name: "📋 OPERATIONS", channels: {
      "needs-attention": "Questions and decisions waiting for the owner.",
      "active-tasks": "Work in progress across connected machines.",
    } },
    { name: "🖥️ INFRASTRUCTURE", channels: {
      "deployments": "Deployment targets, revisions and verification.",
      "maintenance": "Updates, planned restarts and maintenance results.",
    } },
    { name: "📁 PROJECTS", channels: Object.fromEntries([
      ...layout.projects.map(slug => [slug, "Tasks, decisions and updates for " + slug + "."]),
      ["miscellaneous", "Work without a dedicated project channel."],
    ]) },
  ];
  const keys = groups.flatMap(group => Object.keys(group.channels));
  check(!keys.some(k => ["completed", "failures", "machine-status", "activity-log", "memory-management",
    "suggestions", layout.coordinator.toLowerCase() + "-chat"].includes(k)) && keys.length === 5 + layout.projects.length && new Set(keys).size === keys.length,
    "Duplicate or reserved channel name.");
  return groups;
}

function privateOverwrites(target: Target): Overwrite[] {
  return [
    { id: target.guildId, type: 0, deny: "1024", allow: "0" },
    { id: target.botId, type: 1, deny: "0", allow: "1024" },
  ];
}

export function verifyChannel(ch: Channel, target: Target, name: string, parent: string | null, forum = false) {
  check(validId(ch.id) && ch.guild_id === target.guildId && ch.name === name &&
    ch.type === (forum ? 15 : parent === null ? 4 : 0) && (ch.parent_id ?? null) === parent,
    "Channel identity mismatch.");
  const rules = ch.permission_overwrites;
  check(rules?.length === 2 && privateOverwrites(target).every(expected => rules.some(rule =>
    rule.id === expected.id && rule.type === expected.type &&
    rule.allow === expected.allow && rule.deny === expected.deny)),
    "Existing channel permissions differ from the private layout. No overwrite attempted.");
}

export function verifyHook(hook: Hook, target: Target, channel: string) {
  check(validId(hook.id) && hook.guild_id === target.guildId && hook.channel_id === channel &&
    hook.type === 1 && hook.user?.id === target.botId && hook.name === "Sloperations",
    "Webhook ownership or destination mismatch.");
}

// No inbound Discord event can reach this command. The pinned layout, private
// runtime environment and explicit confirmation must agree before any write.
export async function provision(api: API, target: Target, layout: Layout, args: string[]) {
  const { guildId, botId, ownerId } = target;
  check([guildId, botId, ownerId].every(validId) && guildId === layout.guildId,
    "Wrong server or invalid identity.");
  const apply = args.length !== 0;
  check(!apply || (args.length === 2 && args[0] === "--apply" && args[1] === guildId),
    "Apply requires the exact pinned server ID.");
  const groups = sections(layout);
  const me = await api.get(Routes.user()) as { id: string; bot: boolean };
  check(me.bot && me.id === botId, "Bot identity mismatch.");
  const guild = await api.get(Routes.guild(guildId)) as { id: string; name: string; owner_id: string };
  check(guild.id === guildId && guild.name === layout.guildName && guild.owner_id === ownerId,
    "Server ID, name or owner mismatch.");
  const member = await api.get(Routes.guildMember(guildId, botId)) as { user: { id: string }; nick?: string };
  check(member.user.id === botId, "Unexpected guild member.");
  const channels = await api.get(Routes.guildChannels(guildId)) as Channel[];
  const hooks = await api.get(Routes.guildWebhooks(guildId)) as Hook[];
  check(channels.every(c => c.guild_id === guildId) && hooks.every(h => h.guild_id === guildId),
    "Cross-server resources rejected.");

  // Validate all reusable resources before creating anything, including on retry.
  const plan = groups.map(group => {
    const category = unique(channels.filter(c => c.type === 4 && c.name === group.name));
    if (category) verifyChannel(category, target, group.name, null);
    const children = Object.entries<string>(group.channels).map(([name, topic]) => {
      const forum = group === groups.at(-1);
      // Keep old text channels and their history intact alongside the new forums.
      const channel = category && unique(channels.filter(c => c.parent_id === category.id && c.name === name &&
        (!forum || c.type !== 0)));
      if (channel) verifyChannel(channel, target, name, category!.id, forum);
      const hook = channel
        ? unique(hooks.filter(h => h.channel_id === channel.id && h.name === "Sloperations")) : undefined;
      if (hook) verifyHook(hook, target, channel!.id);
      return { name, topic, channel, hook, forum };
    });
    return { name: group.name, category, children };
  });

  const changes: string[] = [];
  const routes: Record<string, { channelId: string; webhookId?: string; forum?: boolean }> = Object.create(null);
  async function create(name: string, parent: string | null, topic?: string, forum = false) {
    changes.push((parent === null ? "category " : "channel ") + name);
    if (!apply) return undefined;
    const channel = await api.post(Routes.guildChannels(guildId), {
      name, type: forum ? 15 : parent === null ? 4 : 0, permission_overwrites: privateOverwrites(target),
      ...(parent === null ? {} : { parent_id: parent, topic }),
    }) as Channel;
    verifyChannel(channel, target, name, parent, forum);
    return channel;
  }

  for (const section of plan) {
    const category = section.category ?? await create(section.name, null);
    for (const child of section.children) {
      const channel = child.channel ?? await create(child.name, category?.id ?? "preview", child.topic, child.forum);
      let hook = child.hook;
      if (!hook) {
        changes.push("webhook #" + child.name);
        if (apply && channel) {
          // The webhook endpoint has no guild parameter. Verify the target immediately before writing.
          const fresh = await api.get(Routes.channel(channel.id)) as Channel;
          check(fresh.id === channel.id && category, "Channel changed during setup.");
          verifyChannel(fresh, target, child.name, category.id, child.forum);
          hook = await api.post(Routes.channelWebhooks(channel.id), { name: "Sloperations" }) as Hook;
          verifyHook(hook, target, channel.id);
        }
      }
      if (channel) routes[child.name] = { channelId: channel.id, webhookId: hook?.id, forum: child.forum };
    }
  }
  if (layout.nickname && member.nick !== layout.nickname) {
    changes.push("bot server nickname");
    if (apply) await api.patch(Routes.guildMember(guildId), { nick: layout.nickname });
  }
  return { changes, manifest: { guildId, botId, ownerId, routes, identities: layout.identities, avatars: layout.avatars } };
}
