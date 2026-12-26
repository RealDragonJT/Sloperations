import { Routes, type REST } from "discord.js";
import { verifyChannel, verifyHook, type Target } from "./provision.js";

type Manifest = Target & {
  routes: Record<string, { channelId: string; webhookId?: string }>;
  identities: Record<string, string>;
};
export type Notice = {
  identity: string;
  title: string;
  description: string;
  color: number;
  url?: string;
};
export type Publish = (channel: string, notice: Notice, message?: string) => Promise<string>;

export function publisher(rest: Pick<REST, "get" | "post" | "patch">,
                          target: Target, manifest: Manifest): Publish {
  if (manifest.guildId !== target.guildId || manifest.botId !== target.botId ||
      manifest.ownerId !== target.ownerId) throw new Error("Foreign route manifest");

  return async (name, notice, message) => {
    const route = manifest.routes[name];
    if (!route?.webhookId || !/^\d{15,22}$/.test(route.webhookId) ||
        !/^\d{15,22}$/.test(route.channelId) || (message && !/^\d{15,22}$/.test(message))) {
      throw new Error("Invalid route");
    }
    const { guildId, ownerId } = target;
    const guild = await rest.get(Routes.guild(guildId)) as { id: string; owner_id: string };
    if (guild.id !== guildId || guild.owner_id !== ownerId) throw new Error("Server changed");
    const channel = await rest.get(Routes.channel(route.channelId)) as Parameters<typeof verifyChannel>[0];
    if (channel.id !== route.channelId || !channel.parent_id) throw new Error("Channel changed");
    verifyChannel(channel, target, name, channel.parent_id);
    // Never store tokens or use URLs from configuration, agents or Discord messages.
    const hook = await rest.get(Routes.webhook(route.webhookId)) as
      Parameters<typeof verifyHook>[0] & { token: string };
    verifyHook(hook, target, channel.id);
    if (hook.id !== route.webhookId || !/^[a-zA-Z0-9._-]+$/.test(hook.token ?? "")) {
      throw new Error("Webhook changed");
    }
    const { identity, ...embed } = notice;
    const username = manifest.identities[identity] ?? manifest.identities.system ?? "Sloperations";
    const body = { allowed_mentions: { parse: [] }, embeds: [embed] };
    const receipt = await (message
      ? rest.patch(Routes.webhookMessage(hook.id, hook.token, message), { auth: false, body })
      : rest.post(Routes.webhook(hook.id, hook.token), {
        auth: false, query: new URLSearchParams({ wait: "true" }), body: { ...body, username },
      })) as { id: string; channel_id: string; webhook_id: string };
    if (!/^\d{15,22}$/.test(receipt.id) || receipt.channel_id !== channel.id ||
        receipt.webhook_id !== hook.id || (message && receipt.id !== message)) {
      throw new Error("Unconfirmed delivery");
    }
    return receipt.id;
  };
}
