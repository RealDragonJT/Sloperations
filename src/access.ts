import { ApplicationCommandOptionType as Option, ApplicationIntegrationType, InteractionContextType, MessageFlags,
  Routes, type REST, type ChatInputCommandInteraction, type RESTPostAPIChatInputApplicationCommandsJSONBody } from "discord.js";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { GuildChat } from "./guild.js";
import { transaction } from "./handoffs.js";

// Extra trust the owner gives one person in one server, or another bot for wake only. It never carries the owner's authority.
export type Scope = "wake" | "media";
const scopes: Record<Scope, string> = { wake: "wake the coordinator by mentioning it", media: "share media with the coordinator" };

export const accessTable = `
  CREATE TABLE IF NOT EXISTS guild_access (
    guild TEXT NOT NULL, user TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY (guild, user, scope)
  );
  CREATE TABLE IF NOT EXISTS guild_revokes (guild TEXT NOT NULL, user TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (guild, user));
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

// Losing media also cancels files queued or being prepared for that person, in the same step, so
// neither a crash nor a new grant brings them back. A queued reply keeps its words.
export function setAccess(db: DatabaseSync, guild: string, user: string, scope: Scope, on: boolean) {
  return transaction(db, () => {
    if (!on && scope === "media") {
      db.prepare("INSERT OR REPLACE INTO guild_revokes VALUES (?,?,?)").run(guild, user, Date.now());
      db.prepare("UPDATE guild_uploads SET count=0 WHERE user=? AND id IN (SELECT id FROM guild_outbox WHERE guild=?)").run(user, guild);
    }
    // Losing wake drops waiting messages to the coordinator. Their files go with them.
    if (!on && scope === "wake") db.prepare("DELETE FROM guild_shared WHERE guild=? AND user=? AND addressed=1").run(guild, user);
    return db.prepare(on ? "INSERT OR IGNORE INTO guild_access VALUES (?,?,?)"
      : "DELETE FROM guild_access WHERE guild=? AND user=? AND scope=?").run(guild, user, scope).changes > 0;
  });
}

const target = [
  { type: Option.User as const, name: "user", description: "Who", required: true },
  { type: Option.String as const, name: "scope", description: "What they may do", required: true,
    choices: Object.entries(scopes).map(([value, name]) => ({ name, value })) },
];
const place = { contexts: [InteractionContextType.Guild], integration_types: [ApplicationIntegrationType.GuildInstall] };

// The bot's full command set in a server that is on.
export const commands: RESTPostAPIChatInputApplicationCommandsJSONBody[] = [
  { ...place, name: "access", description: "Owner only. Choose who may wake the coordinator here", options: [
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

type Context = { db?: DatabaseSync; chat?: Pick<GuildChat, "enabled" | "dropRevoked" | "dropFiles">; owner: string; bot: string };

export async function onCommand(event: ChatInputCommandInteraction, { db, chat, owner, bot }: Context) {
  const guild = event.guildId, user = event.user;
  if (event.applicationId !== bot || !guild || user.bot || event.commandName !== "access") return;
  const say = async (content: string) => {
    await event.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  };
  if (!db || !chat?.enabled(guild)) return say("Server chat is off here.");

  // Discord lets server admins open any command, so the owner's ID is the only check that counts.
  if (user.id !== owner) return say("Only the coordinator's owner can change access.");
  const action = event.options.getSubcommand();
  if (action === "list") {
    const rows = db.prepare("SELECT user,group_concat(scope,', ') AS scopes FROM guild_access WHERE guild=? GROUP BY user").all(guild);
    const page = (from: number) => rows.slice(from, from + 40).map(row => "<@" + row.user + "> " + row.scopes).join("\n");
    await say(page(0) || "Nobody else has access here.");
    for (let from = 40; from < rows.length; from += 40) {
      await event.followUp({ content: page(from), flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    }
    return;
  }
  if (action !== "grant" && action !== "revoke") return;
  const who = event.options.getUser("user", true);
  const scope = event.options.getString("scope", true) as Scope;
  if (!Object.hasOwn(scopes, scope)) return;
  if (who.id === owner) return say("You always have access.");
  if (who.id === bot) return say("Choose someone else.");
  if (action === "grant" && !event.options.getMember("user")) return say("Choose someone in this server.");
  if (action === "grant" && who.bot && scope !== "wake") return say("Bots can only have wake access.");
  const changed = setAccess(db, guild, who.id, scope, action === "grant");
  if (action === "revoke" && scope === "wake") chat.dropRevoked(guild, who.id);
  if (action === "revoke" && scope === "media") chat.dropFiles(guild, who.id);
  return say("<@" + who.id + "> " + (action === "grant" ? changed ? "can now " : "can already "
    : changed ? "can no longer " : "already couldn't ") + scopes[scope] + " in this server.");
}
