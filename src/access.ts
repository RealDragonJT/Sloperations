import { ApplicationCommandOptionType as Option, ApplicationIntegrationType, InteractionContextType, MessageFlags,
  PermissionFlagsBits, Routes, type REST, type ChatInputCommandInteraction, type RESTPostAPIChatInputApplicationCommandsJSONBody } from "discord.js";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { GuildChat } from "./guild.js";
import { sensitive } from "./media.js";

// Extra trust the owner gives one user in one server. It never carries the owner's authority.
export type Scope = "wake" | "media";
const scopes: Record<Scope, string> = { wake: "summon the coordinator", media: "share media with the coordinator" };

export const accessTable = `
  CREATE TABLE IF NOT EXISTS guild_access (
    guild TEXT NOT NULL, user TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY (guild, user, scope)
  );
`;

// Server chat is available, and the owner turned it on for this server.
export const available = "enabled=1 AND (SELECT json_extract(policy,'$.guilds') FROM profile WHERE id=1)=1";

// Always reads the database, so a revoke or "off" counts at once. The owner needs no grant.
export function allowed(db: DatabaseSync, guild: string, user: string, scope: Scope) {
  return !!db.prepare(`SELECT 1 FROM guilds WHERE guild=? AND ${available} AND (
    ?=(SELECT json_extract(binding,'$[1]') FROM profile WHERE id=1)
    OR EXISTS (SELECT 1 FROM guild_access AS a WHERE a.guild=guilds.guild AND a.user=? AND a.scope=?))`)
    .get(guild, user, user, scope);
}

export function setAccess(db: DatabaseSync, guild: string, user: string, scope: Scope, on: boolean) {
  return db.prepare(on ? "INSERT OR IGNORE INTO guild_access VALUES (?,?,?)"
    : "DELETE FROM guild_access WHERE guild=? AND user=? AND scope=?").run(guild, user, scope).changes > 0;
}

const target = [
  { type: Option.User as const, name: "user", description: "Who", required: true },
  { type: Option.String as const, name: "scope", description: "What they may do", required: true,
    choices: Object.entries(scopes).map(([value, name]) => ({ name, value })) },
];
const place = { contexts: [InteractionContextType.Guild], integration_types: [ApplicationIntegrationType.GuildInstall] };

// The bot's full command set in a server that is on.
export const commands: RESTPostAPIChatInputApplicationCommandsJSONBody[] = [
  { ...place, name: "summon", description: "Bring the coordinator into this conversation", options: [
    { type: Option.String, name: "prompt", description: "What you want to say. Everyone here can see it.", required: true, max_length: 1800 },
    { type: Option.Attachment, name: "file", description: "A file to share. Needs media access." },
  ] },
  { ...place, name: "access", description: "Owner only. Choose who may summon the coordinator here", options: [
    { type: Option.Subcommand, name: "grant", description: "Give one user access in this server", options: target },
    { type: Option.Subcommand, name: "revoke", description: "Remove one user's access in this server", options: target },
    { type: Option.Subcommand, name: "list", description: "Show who has access in this server" },
  ] },
];

// For a bridge started without server chat, which would otherwise leave old commands visible.
export async function removeCommands(file: string, rest: Pick<REST, "put">, bot: string) {
  if (!existsSync(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  let guilds: string[] = [];
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guilds'").get()) {
      guilds = db.prepare("SELECT guild FROM guilds").all().map(row => String(row.guild));
    }
  } finally { db.close(); }
  const results = await Promise.allSettled(guilds.map(guild => rest.put(Routes.applicationGuildCommands(bot, guild), { body: [] })));
  if (results.some(r => r.status === "rejected")) throw new Error("Commands not removed");
}

type Context = { db?: DatabaseSync; chat?: Pick<GuildChat, "enabled" | "summon" | "full" | "offs">; owner: string; bot: string };

export async function onCommand(event: ChatInputCommandInteraction, { db, chat, owner, bot }: Context) {
  const guild = event.guildId, channel = event.channelId, user = event.user;
  if (event.applicationId !== bot || !guild || !channel || user.bot) return;
  const say = async (content: string) => {
    await event.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  };
  if (!db || !chat?.enabled(guild)) return say("Server chat is off here.");

  if (event.commandName === "access") {
    // Discord lets server admins open any command, so the owner's ID is the only check that counts.
    if (user.id !== owner) return say("Only the coordinator's owner can change access.");
    const action = event.options.getSubcommand();
    if (action === "list") {
      const rows = db.prepare("SELECT user,group_concat(scope,', ') AS scopes FROM guild_access WHERE guild=? GROUP BY user").all(guild);
      const lines = rows.slice(0, 40).map(row => "<@" + row.user + "> " + row.scopes);
      if (rows.length > 40) lines.push("and " + (rows.length - 40) + " more");
      return say(lines.join("\n") || "Nobody else has access here.");
    }
    if (action !== "grant" && action !== "revoke") return;
    const who = event.options.getUser("user", true);
    const scope = event.options.getString("scope", true) as Scope;
    if (!Object.hasOwn(scopes, scope)) return;
    if (who.id === owner) return say("You always have access.");
    if (action === "grant" && (who.bot || !event.options.getMember("user"))) return say("Choose a person in this server.");
    const changed = setAccess(db, guild, who.id, scope, action === "grant");
    return say("<@" + who.id + "> " + (action === "grant" ? changed ? "can now " : "can already "
      : changed ? "can no longer " : "already couldn't ") + scopes[scope] + " in this server.");
  }

  if (event.commandName !== "summon") return;
  const text = event.options.getString("prompt", true).trim();
  const file = event.options.getAttachment("file");
  if (!allowed(db, guild, user.id, "wake")) return say("You don't have access to summon the coordinator here.");
  if (file && !allowed(db, guild, user.id, "media")) return say("You don't have access to share media here. Nothing was sent.");
  if (!text) return say("Add a prompt.");
  if (sensitive(text)) return say("This looks like it contains a secret. Nothing was sent.");
  // Answers are ordinary posts, so check now that one can follow. Only threads can be missing from the cache.
  const needed = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.ReadMessageHistory |
    (event.channel && !event.channel.isThread() ? PermissionFlagsBits.SendMessages : PermissionFlagsBits.SendMessagesInThreads);
  if (!event.appPermissions.has(needed)) return say("I can't post in this channel. Nothing was sent.");
  if (chat.full(channel)) return say("Too many people are waiting here. Try again soon.");

  const offs = chat.offs(guild);
  // Discord hides what was typed into a command. Posting it gives the room
  // context and gives the coordinator a message to reply to.
  // If the receipt is lost, look for the post before giving up.
  const id = await event.reply({ withResponse: true, allowedMentions: { parse: [] }, flags: MessageFlags.SuppressEmbeds,
    content: "<@" + user.id + ">" + (file ? " (with a file)" : "") + "\n>>> " + text })
    .then(response => response.resource?.message?.id, async () => (await event.fetchReply()).id);
  // Access or the server setting may have changed while Discord answered. Off then on counts too.
  const accepted = id && chat.offs(guild) === offs && (!file || allowed(db, guild, user.id, "media")) && chat.summon({
    id, type: 0, guild_id: guild, channel_id: channel, content: text,
    author: { id: user.id, username: user.username, global_name: user.globalName },
    member: { nick: event.member && "nickname" in event.member ? event.member.nickname : event.member?.nick },
    ...(file ? { attachments: [{ id: file.id, filename: file.name, size: file.size, url: file.url, ephemeral: true as const,
      ...(file.contentType ? { content_type: file.contentType } : {}) }] } : {}),
  });
  // editReply refuses after a lost receipt, so edit the post directly.
  if (!accepted) await event.webhook.editMessage("@original", { content: "This couldn't be sent to the coordinator. Try again.", allowedMentions: { parse: [] } });
}
