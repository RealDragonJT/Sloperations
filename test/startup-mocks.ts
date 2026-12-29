// Loaded before dist/src/live.js by startup.test.ts. Replaces Discord, T3 and the
// CLI inside that process, then plays one short invented scenario.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, Events } from "discord.js";
import { queuePost } from "../src/guild.js";
import { openRequest } from "../src/requests.js";

const { DISCORD_OWNER_ID: owner, DISCORD_BOT_ID: bot, DISCORD_GUILD_ID: home, STATE_DIRECTORY: state } = process.env;
const server = "900000000000000002", channel = "910000000000000001", dm = "950000000000000001";
const seen: { kind: string; [key: string]: unknown }[] = [];
const note = (kind: string, detail: object) => {
  const entry = { kind, ...detail };
  seen.push(entry);
  console.log("@" + JSON.stringify(entry));
};
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 1500 && !ready(); i++) await sleep(10);
  if (!ready()) { console.log("@" + JSON.stringify({ kind: "timeout" })); process.exit(3); }
};

let runs = 0;
childProcess.execFile = ((_: string, args: string[], _options: object, done: (e: null, out: string) => void) => {
  let input = "";
  const answer = () => {
    note("cli", { args, input });
    done(null, args[0] === "auth" ? "session" : args[1] === "show"
      ? JSON.stringify({ messages: [{ role: "assistant", runId: "dm-run", text: "PRIVATE answer" }] })
      : JSON.stringify({ threadId: "chat", runId: "server-run-" + ++runs, delivery: "started" }));
  };
  return { stdin: { on() {}, end(text?: string) { input = text ?? ""; setTimeout(answer, 5); } } };
}) as never;
syncBuiltinESMExports();

globalThis.fetch = (async (url: string, init: RequestInit) => {
  const { method, params } = JSON.parse(String(init.body));
  const token = new Headers(init.headers).get("authorization");
  if (!String(url).startsWith("http://127.0.0.1:")) throw new Error("Unexpected request");
  if (method === "events/poll") {
    return Response.json({ id: 1, result: { cursor: "a", events: [], truncated: false, hasMore: false } });
  }
  if (params.name === "t3_thread_send") note("grant", { token, args: params.arguments });
  const structuredContent = params.name === "t3_thread_read"
    ? { thread: { threadId: "chat", pendingRequestCount: 0, activeRunId: null }, items: [], recentRuns: [], earlierPosition: null }
    : params.name === "t3_thread_send" ? { threadId: "chat", messageId: "m", runId: "dm-run" }
    : params.name === "t3_thread_wait"
      ? { threadId: "chat", timedOut: false, status: "completed", runId: params.arguments.runId } : { requestIds: [] };
  return Response.json({ id: 1, result: { structuredContent } });
}) as typeof fetch;

Client.prototype.login = async function (this: Client) {
  note("login", { intents: Number(this.options.intents.bitfield) });
  let id = 0;
  const rest = (method: string) => async (path: string, options?: { body?: unknown }) => {
    if (method === "get") return { user: { id: owner } };
    if (path.startsWith("/applications/")) { note("commands", { path, body: options?.body }); return []; }
    note("rest", { method, path, body: options?.body });
    return { id: String(960000000000000000n + BigInt(++id)), channel_id: dm };
  };
  Object.assign(this, {
    user: { id: bot }, guilds: { cache: new Map([[home, {}]]) }, users: { createDM: async () => ({ id: dm, recipientId: owner }) },
    rest: { get: rest("get"), post: rest("post"), put: rest("put"), patch: rest("patch"), delete: rest("delete") },
    destroy: async () => {},
  });
  setTimeout(() => {
    this.emit(Events.ClientReady, this as Client<true>);
    void play(this);
  }, 5);
  return "";
};

async function play(client: Client) {
  let next = 0;
  const say = (author: object, content: string, extra: object = {}) => {
    const d = { id: String(940000000000000000n + BigInt(++next)), type: 0, author, content, guild_id: server, channel_id: channel, ...extra };
    client.emit(Events.Raw as never, { t: "MESSAGE_CREATE", d } as never);
    return d.id;
  };
  const guest = { id: "930000000000000002", username: "guest" }, me = { id: owner, username: "owner" };
  const mention = { mentions: [{ id: bot }] };
  const posts = () => seen.filter(s => s.kind === "rest");
  await sleep(300);
  say(guest, "before it is on", mention);
  say(me, "!guild on");
  if (process.env.COORDINATOR_GUILDS === "true") {
    await until(() => posts().length === 1);
    say(guest, "ungranted ping", mention);
    client.emit(Events.InteractionCreate, {
      isChatInputCommand: () => true, commandName: "access", applicationId: bot, guildId: server, user: { id: owner, bot: false },
      options: { getSubcommand: () => "grant", getUser: () => ({ id: guest.id, bot: false }), getMember: () => ({}), getString: () => "wake" },
      reply: async (body: object) => { note("answer", { body }); },
    } as never);
    await until(() => seen.some(s => s.kind === "answer"));
    const ask = say(guest, "PUBLIC hello", mention);
    await until(() => seen.some(s => s.kind === "cli" && String(s.input).startsWith("[Server chat")));
    const db = new DatabaseSync(join(state!, "conversation.sqlite"));
    queuePost(db, ask, "reply", "Public reply");
    await until(() => posts().length === 2);
    openRequest(db, { message: ask, kind: "general", request: "Do the thing", scope: "Once" });
    db.close();
    await until(() => posts().length === 3);
    // The owner presses Approve on the card, twice.
    const sent = posts()[2]!.body as { components: { components: { custom_id: string }[] }[] };
    for (let i = 0; i < 2; i++) client.emit(Events.InteractionCreate, { applicationId: bot, guildId: null, channelId: dm, user: me,
      message: { id: "960000000000000003", author: { id: bot }, webhookId: null }, isButton: () => true, isChatInputCommand: () => false,
      customId: sent.components[0]!.components[0]!.custom_id, update: async (body: object) => { note("update", { body }); } } as never);
    await until(() => posts().length === 4);
    say(me, "!guild off");
    await until(() => posts().length === 5);
    say(guest, "after it is off", mention);
  } else await sleep(2500);
  const before = posts().length;
  say(me, "PRIVATE hi", { guild_id: undefined, channel_id: dm });
  await until(() => posts().length === before + 1);
  process.emit("SIGTERM");
}
