import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Client, Events, GatewayIntentBits, Routes } from "discord.js";
import { Bridge, type Source } from "./bridge.js";
import { Panels } from "./panel.js";
import { onControl } from "./interactions.js";
import { Coordinator, isOwnerDM } from "./coordinator.js";
import { attached, body, type Discord, type Message } from "./discord.js";
import { cli, finalReply, localMcp } from "./host.js";
import { T3 } from "./t3.js";
import { Turns } from "./turns.js";
import { publisher, type Manifest } from "./publish.js";
import { machines, Router } from "./routing.js";
import { Forums } from "./forums.js";
import { ForumDiscord } from "./forum-discord.js";
import { conversation } from "./forum-source.js";
import { Fleet } from "./fleet.js";
import { deliver, enqueue, openStore, policy, resting, withdrawGuilds } from "./continuity.js";
import { reconcile } from "./handoffs.js";
import { activityProbe, noteDM } from "./activity.js";
import { Attachments } from "./attachments.js";
import { sendPrivate, sendVoice } from "./private-send.js";
import { elevenLabs, Speaker, voiceSettings } from "./voice.js";
import { toVoiceNote } from "./video.js";
import { GuildChat } from "./guild.js";
import { onCommand, removeCommands } from "./access.js";
import { Requests } from "./requests.js";
import { decider } from "./guild-decisions.js";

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
  const grant = process.env.T3_ANSWER_TOKEN_FILE;
  const checkChat = process.env.COORDINATOR_T3_ACTIVITY === "true";
  const steering = process.env.COORDINATOR_STEERING === "true";
  if (steering && !grant) throw new Error("Steering needs T3_ANSWER_TOKEN_FILE");
  const activityThread = () => coordinator.threadId();
  const call = localMcp(Number(setting("T3_PORT")), cli, fetch,
    grant ? readFileSync(grant, "utf8").trim() : undefined, checkChat ? activityThread : undefined,
    steering ? activityThread : undefined);
  const t3 = new T3(call);
  const guilds = process.env.COORDINATOR_GUILDS === "true";
  if (guilds && !(steering && process.env.COORDINATOR_TOOLS === "true")) {
    throw new Error("Server chat needs COORDINATOR_TOOLS and COORDINATOR_STEERING");
  }
  const useForums = process.env.PROJECT_FORUMS === "true";
  const forumParents = new Set<string>();
  const forums = new Map<string, Forums>();
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages,
      ...(guilds || useForums ? [GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] : [])],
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
  const file = join(state, "conversation.sqlite");
  const project = setting("T3_PROJECT");
  const store = process.env.COORDINATOR_TOOLS === "true"
    ? openStore(file, project, { ...owner, project, bot: botId }, policy(process.env)) : undefined;
  if (!store) withdrawGuilds(file, { ...owner, project, bot: botId });
  const attachments = store && process.env.COORDINATOR_ATTACHMENTS === "true"
    ? new Attachments(store, file, process.env.COORDINATOR_VIDEO === "true") : undefined;
  const discord: Discord = {
    send: sendPrivate(client.rest, dm.id),
    async edit(channel, id, payload) {
      if (channel !== dm.id) throw new Error("Unexpected destination");
      await client.rest.patch(Routes.channelMessage(dm.id, id), { body: payload });
    },
  };
  let initialized = false;
  const coordinator = new Coordinator(file, {
    attachments,
    report: log,
    compact: !!store,
    eventsReady: () => initialized,
    turns: steering ? new Turns(t3, finalReply(cli), log) : undefined,
    ...owner, project, provider: setting("T3_PROVIDER"), model: setting("T3_MODEL"),
  }, cli);
  const probe = store && checkChat ? activityProbe(store, t3, activityThread, project) : undefined;
  const shareQuestions = process.env.SHARE_QUESTIONS === "true";
  const sources = new Map<string, Source>([
    [machine, { t3, shareQuestions }],
  ]);
  const bridge = new Bridge(join(state, "events.sqlite"), owner, discord, sources);
  let synced = false;
  let failures = 0;
  let stopping = false;
  let delivery: Promise<void> | undefined;
  let deliveryTimer: NodeJS.Timeout | undefined;
  let recovery: Promise<void> | undefined;
  let recoveryTimer: NodeJS.Timeout | undefined;
  function recover(apis: ReadonlyMap<string, T3>) {
    if (!store || stopping) return;
    recovery = reconcile(store, apis)
      .catch(() => log("Coordinator handoff checks pending"))
      .finally(() => {
        if (!stopping) recoveryTimer = setTimeout(() => recover(apis), 30000);
      });
  }
  let nextCleanup = 0;
  function drain() {
    if (!store || stopping) return;
    if (attachments && Date.now() >= nextCleanup) {
      nextCleanup = Date.now() + 300000;
      try { attachments.clean(); } catch { log("Private attachment cleanup failed"); }
    }
    // A server turn can outlast the bridge that started it. Without server chat, nothing else ends its limits.
    const thread = !chat && store.prepare("SELECT 1 FROM guild_turn").get() ? coordinator.threadId() : undefined;
    if (thread) void t3.idle(thread).then(idle => { if (idle && !stopping) store.exec("DELETE FROM guild_turn"); }).catch(() => {});
    delivery = deliver(store, discord, Date.now, probe, attachments)
      .catch(() => log("Coordinator DM delivery pending"))
      .finally(() => {
        if (!stopping) deliveryTimer = setTimeout(drain, 5000);
      });
  }
  let timer: NodeJS.Timeout;
  let routingTimer: NodeJS.Timeout | undefined;
  let routing: Promise<void> | undefined;
  let router: Router | undefined;
  function enableRouting() {
    const file = join(state, "fleet.json");
    if (!existsSync(file)) return;
    const fleet = machines(JSON.parse(readFileSync(file, "utf8")), machine);
    // Private recovery depends only on explicitly configured sources.
    // Project webhooks and status-only discovery are independent.
    const apis = new Map(fleet.map(m => [m.environmentId,
      m.alias === machine ? t3 : new T3(call, m.environmentId)]));
    recover(apis);
    const target = { guildId: guild, botId, ownerId: userId };
    const manifest: Manifest = JSON.parse(readFileSync(join(state, "routes.json"), "utf8"));
    for (const route of Object.values(manifest.routes)) if (route.forum) forumParents.add(route.channelId);
    const publish = publisher(client.rest, target, manifest);
    const configured = new Map<string, Source>();
    for (const m of fleet) {
      const local = m.alias === machine;
      const api = apis.get(m.environmentId)!;
      const scope = m.forums;
      if (scope && useForums) {
        const port = scope.port ?? Number(setting("T3_PORT"));
        const token = readFileSync(scope.tokenFile, "utf8").trim();
        const board = new ForumDiscord(client.rest, target, manifest);
        forums.set(m.environmentId, new Forums(join(state, "forums-" + m.environmentId + ".sqlite"),
          board, m, scope, row => conversation(port, token, m.environmentId, local || !!scope.port, row, scope.userdata),
          (post, event) => bridge.forumReply(post, event)));
      }
      configured.set(m.alias, {
        routed: true,
        t3: api, shareQuestions: local ? shareQuestions : m.shareQuestions === true,
        panels: m.questionChannels && new Panels(client.rest, target, manifest, m, api,
          local ? setting("T3_PROJECT") : undefined, forums.get(m.environmentId)),
      });
    }
    const worker = router = new Router(join(state, "routing.sqlite"), publish,
      JSON.stringify([guild, botId, userId]), (alias, thread) => bridge.questionUrl(alias, thread));
    for (const [alias, source] of configured) sources.set(alias, source);
    const discovery = process.env.DISCOVER_FLEET === "true";
    if (!discovery) worker.inventory(fleet);
    const channels = discovery ? JSON.parse(readFileSync(join(state, "layout.json"), "utf8")).projects : [];
    const inventory = new Fleet(t3, call, fleet.map(host => ({
      host, api: configured.get(host.alias)!.t3, automatic: false,
    })), channels);
    const inbox = join(state, "operations");
    mkdirSync(inbox, { recursive: true, mode: 0o700 });
    let refreshAt = 0;
    let discoveryHealthy: boolean | undefined;
    let healthy: boolean | undefined;
    async function tick() {
      if (discovery && Date.now() >= refreshAt) {
        const ok = await inventory.discover(hosts => worker.inventory(hosts)).catch(() => false);
        if (discoveryHealthy !== ok) log(ok ? "T3 inventory healthy" : "T3 inventory incomplete. Retrying.");
        discoveryHealthy = ok;
        refreshAt = Date.now() + (ok ? 300_000 : 60_000);
      }
      const results = await Promise.allSettled([...inventory.members.values()].map(({host, api, automatic}) =>
        worker.sync(host, api, automatic ? undefined : bridge,
          host.alias === machine ? setting("T3_PROJECT") : undefined,
          forums.has(host.environmentId) ? rows => forums.get(host.environmentId)!.sync(rows) : undefined)));
      let complete = results.every(r => r.status === "fulfilled");
      try { worker.collect(inbox); }
      catch { complete = false; }
      const sent = await worker.flush().then(() => true, () => false);
      if (healthy !== (complete && sent)) {
        healthy = complete && sent;
        log(healthy ? "Discord routing healthy" : !sent ? "Discord delivery pending" : "T3 fleet sync pending");
      }
      if (!stopping) routingTimer = setTimeout(() => { routing = tick(); }, 20_000);
    }
    return tick;
  }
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
  const post = async (text: string) => {
    // Keep private model output short and avoid cutting a surrogate pair in half.
    const limit = 1900;
    const shortened = text.length > 2000
      ? text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") + "… (full reply in T3)" : text;
    await client.rest.post(Routes.channelMessages(dm.id), { body: body(shortened) });
  };
  // A voice problem never stops the bridge. It leaves text replies as they are.
  let voice: ReturnType<typeof voiceSettings>;
  try { voice = voiceSettings(process.env); }
  catch { log("Voice replies disabled. Check voice settings."); }
  const speaker = new Speaker({ provider: voice && elevenLabs(voice), encode: toVoiceNote,
    send: sendVoice(client.rest, dm.id, botId), text: post, report: log });
  const send = (text: string, id?: string) => id ? speaker.reply(text, id) : post(text);
  let decide: ReturnType<typeof decider>;
  try { decide = guilds ? decider(process.env) : undefined; }
  catch { log("Server chat decider disabled. Check its settings."); }
  const chat = store && guilds ? new GuildChat(store, client.rest, {
    owner: userId, bot: botId, notify: post, report: log,
    decide, attachments, role: id => client.guilds.cache.get(id)?.members?.me?.roles.botRole?.id,
    parent: id => { const place = client.channels.cache.get(id); return place?.isThread() ? place.parentId ?? undefined : undefined; },
    off: () => requests?.recheck(),
    turn: compose => coordinator.serverTurn(compose),
    ended: (latest, run) => coordinator.serverTurnEnded(latest, run),
  }) : undefined;
  if (!chat) void removeCommands(file, client.rest, botId).catch(() => log("Server commands not removed. Restart to retry."));
  const requests = store && chat ? new Requests(store, client.rest, {
    ...owner, bot: botId, report: log, warn: (id, text) => { enqueue(store, "request#" + id, "task", text); }, hold: () => {
      if (!resting(store, Date.now(), !!probe)) return false;
      // The owner may be active in T3. The probe limits how often it looks.
      void probe?.().catch(() => {});
      return true;
    },
    tell: (id, compose, accepted) => coordinator.decided(id, compose, accepted, send),
  }) : undefined;
  async function handle(event: Message & { id: string }) {
    if (stopping || !isOwnerDM(owner, event)) return;
    if (store) {
      try { noteDM(store, owner, event); }
      catch { log("Could not record DM activity"); }
    }
    const files = attached(event).length > 0;
    const about = requests?.about(event);
    if (event.type === 19 && !files && !about) {
      const outcome = await bridge.reply(event);
      if (outcome === "invalid") await send("That choice isn't available. Reply to the original question.");
      if (outcome === "denied") await send("T3 rejected my access to this thread. Please answer in T3.");
      if (outcome === "ignored") await send("That reply has no open question. Send a new DM to chat.");
      return;
    }
    if (!files && !about && (event.type !== 0 || event.message_reference)) return;
    if (!files && event.content.trim() === "!status") {
      return send("Discord connected · " + machine + (synced ? " · T3 connected" : " · T3 sync pending"));
    }
    await coordinator.receive(event, send, about);
  }
  client.on(Events.InteractionCreate, event => {
    if (stopping) return;
    if (event.isChatInputCommand()) {
      void onCommand(event, { db: store, chat, owner: userId, bot: botId }).catch(() => log("Server command failed"));
      return;
    }
    if (requests?.handles(event)) {
      void requests.click(event).catch(() => log("Server request button not acknowledged"));
      return;
    }
    void onControl(event, { guildId: guild, botId, ownerId: userId }, bridge, coordinator, send)
      .catch(() => log("Discord question interaction failed. Check T3 before retrying."));
  });
  client.on(Events.Raw, packet => {
    if (packet.t !== "MESSAGE_CREATE") return;
    if (packet.d.guild_id) {
      // Owner input is consumed in snowflake order from verified REST history, including after reconnects.
      if (packet.d.guild_id === guild) {
        const channel = client.channels.cache.get(packet.d.channel_id);
        if ((channel?.isThread() && forumParents.has(channel.parentId ?? "")) ||
            [...forums.values()].some(f => f.owns(packet.d.channel_id))) return;
      }
      void chat?.receive(packet.d).catch(() => log("Server message skipped"));
      return;
    }
    void handle(packet.d).catch(() => {
      log("DM processing failed. Check T3 before retrying.");
      void send("I couldn't confirm that request. Check T3 before retrying.").catch(() => {});
    });
  });
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    clearTimeout(routingTimer);
    clearTimeout(deliveryTimer);
    clearTimeout(recoveryTimer);
    await Promise.all([delivery, recovery, chat?.close(), requests?.close()]);
    store?.close();
    await routing;
    router?.close();
    await client.destroy();
    await Promise.all([bridge.close(), coordinator.close()]);
    for (const f of forums.values()) f.close();
  };
  process.once("SIGTERM", () => void stop());
  process.once("SIGINT", () => void stop());
  log("Discord ready. Bot, guild and owner DM verified.");
  drain();
  let tick;
  try { tick = enableRouting(); }
  catch { log("Discord routing disabled. Check fleet and routes."); }
  await poll();
  if (!stopping && tick) routing = tick();
}

start().catch(() => {
  console.error("Sloperations startup failed. Check settings, bot membership and credentials.");
  process.exit(1);
});
