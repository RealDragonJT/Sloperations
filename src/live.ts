import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Client, Events, GatewayIntentBits, Routes } from "discord.js";
import { Bridge } from "./bridge.js";
import { Coordinator, isOwnerDM } from "./coordinator.js";
import { body, type Discord, type Message } from "./discord.js";
import { cli, localMcp } from "./host.js";
import { T3 } from "./t3.js";

const log = (message: string) => console.log(message);

function setting(key: string) {
  const value = process.env[key]?.trim();
  if (!value) throw new Error("Missing setting: " + key);
  return value;
}

function discordId(key: string) {
  const id = setting(key);
  if (!/^\d{15,22}$/.test(id)) throw new Error("Invalid ID");
  return id;
}

async function start() {
  process.umask(0o077);
  const state = setting("STATE_DIRECTORY");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const token = readFileSync(setting("DISCORD_TOKEN_FILE"), "utf8").trim();
  const userId = discordId("DISCORD_OWNER_ID");
  const botId = discordId("DISCORD_BOT_ID");
  const guild = discordId("DISCORD_GUILD_ID");
  const machine = setting("MACHINE_ALIAS");
  const t3 = new T3(localMcp(Number(setting("T3_PORT"))));
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages],
    allowedMentions: { parse: [], repliedUser: false },
    rest: { retries: 0, timeout: 15_000 },
  });
  client.on(Events.Error, () => log("Discord client error"));
  client.on(Events.ShardError, () => log("Discord connection error"));
  client.on(Events.ShardReconnecting, () => log("Discord reconnecting"));
  client.on(Events.ShardResume, () => log("Discord session resumed"));
  client.on(Events.Invalidated, () => process.exit(1));
  const ready = new Promise<void>(resolve => client.once(Events.ClientReady, () => resolve()));
  await client.login(token);
  await ready;
  if (client.user?.id !== botId || !client.guilds.cache.has(guild)) {
    throw new Error("Discord identity or guild mismatch");
  }
  const member = await client.rest.get(Routes.guildMember(guild, userId)) as { user: { id: string; bot?: boolean } };
  if (member.user.id !== userId || member.user.bot) throw new Error("Invalid owner");
  const dm = await client.users.createDM(userId);
  if (dm.recipientId !== userId) throw new Error("DM recipient mismatch");
  const owner = { userId, dmChannelId: dm.id };
  const discord: Discord = {
    async send(channel, payload) {
      if (channel !== dm.id) throw new Error("Unexpected destination");
      return await client.rest.post(Routes.channelMessages(dm.id), { body: payload }) as
        { id: string; content: string };
    },
    async edit(channel, id, payload) {
      if (channel !== dm.id) throw new Error("Unexpected destination");
      await client.rest.patch(Routes.channelMessage(dm.id, id), { body: payload });
    },
  };
  let initialized = false;
  const coordinator = new Coordinator(join(state, "conversation.sqlite"), {
    eventsReady: () => initialized,
    ...owner, project: setting("T3_PROJECT"), provider: setting("T3_PROVIDER"), model: setting("T3_MODEL"),
  }, cli);
  const shareQuestions = process.env.SHARE_QUESTIONS === "true";
  const bridge = new Bridge(join(state, "events.sqlite"), owner, discord, new Map([
    [machine, { t3, shareQuestions }],
  ]));
  let synced = false;
  let failures = 0;
  let stopping = false;
  let timer: NodeJS.Timeout;
  const poll = async () => {
    let delay = 15_000;
    try {
      const result = await bridge.sync(machine);
      // Only the first successful sync is required. Later retries resume saved cursors.
      initialized = true;
      if (!synced) log("T3 event sync healthy");
      if (result.truncated) log("T3 event history gap. Check pending requests in T3.");
      synced = true;
      failures = 0;
      if (result.more) delay = 1000;
    } catch {
      synced = false;
      if (!failures) log("T3 sync failed. Retrying.");
      delay = Math.min(120_000, 5000 * 2 ** Math.min(failures++, 5));
    }
    if (!stopping) timer = setTimeout(poll, delay);
  };
  const send = async (text: string) => {
    // Keep private model output short and avoid cutting a surrogate pair in half.
    const limit = 1900;
    const shortened = text.length > 2000
      ? text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") + "… (full reply in T3)" : text;
    await client.rest.post(Routes.channelMessages(dm.id), { body: body(shortened) });
  };
  async function handle(event: Message & { id: string }) {
    if (stopping || !isOwnerDM(owner, event)) return;
    if (event.type === 19) {
      const outcome = await bridge.reply(event);
      if (outcome === "invalid") await send("That choice isn't available. Reply to the original question.");
      if (outcome === "ignored") await send("That reply has no open question. Send a new DM to chat.");
      return;
    }
    if (event.type !== 0 || event.message_reference) return;
    if (event.content.trim() === "!status") {
      return send("Discord connected · " + machine + (synced ? " · T3 connected" : " · T3 sync pending"));
    }
    await coordinator.receive(event, send);
  }
  client.on(Events.Raw, packet => {
    if (packet.t !== "MESSAGE_CREATE") return;
    void handle(packet.d).catch(() => {
      log("DM processing failed. Check T3 before retrying.");
      void send("I couldn't confirm that request. Check T3 before retrying.").catch(() => {});
    });
  });
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    await client.destroy();
    await Promise.all([bridge.close(), coordinator.close()]);
  };
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
  log("Discord ready. Bot, guild and owner DM verified.");
  await poll();
}

start().catch(() => {
  console.error("Sloperations startup failed. Check settings, bot membership and credentials.");
  process.exit(1);
});
