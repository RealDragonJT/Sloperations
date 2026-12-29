import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, Events, GatewayIntentBits, PermissionFlagsBits as P } from "discord.js";
import { allowed, commands, onCommand, setAccess } from "../src/access.js";
import { openStore, policy } from "../src/continuity.js";
import { GuildChat, guidance, queuePost, type GuildEvent } from "../src/guild.js";

// Everything here is invented. Raw interactions go through the real discord.js
// parser. Only its network calls and the model turn are replaced.
const server = "900000000000000001", other = "900000000000000002", lobby = "910000000000000001", thread = "910000000000000002";
const bot = "920000000000000001", owner = "930000000000000001", guest = "930000000000000002", admin = "930000000000000003";
const everything = P.ViewChannel | P.ReadMessageHistory | P.SendMessages | P.SendMessagesInThreads;

type Raw = { user?: string; guild?: string; channel?: string; permissions?: bigint; bot?: boolean };
type Reply = { type: number; data: { content: string; flags?: number; allowed_mentions: object } };

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "access-"));
  const file = join(dir, "conversation.sqlite");
  const profile = { userId: owner, dmChannelId: "950000000000000001", project: "test", bot };
  const reopen = (env: NodeJS.ProcessEnv) => openStore(file, "test", profile, policy(env));
  const db = reopen({ COORDINATOR_GUILDS: "true" });
  const turns: string[] = [], decided: string[] = [], posts: { path: string; body: Record<string, any> }[] = [];
  const sets: { path: string; names: string[] }[] = [], reports: string[] = [];
  const state = { busy: false, failPut: 0, status: 500, during: () => {}, lose: false };
  let next = 0;
  const create = () => new GuildChat(db, {
    get: async () => ({}), patch: async () => ({}), delete: async () => ({}),
    post: async (path: string, options: { body: Record<string, any> }) => {
      posts.push({ path, body: options.body });
      return { id: String(960000000000000000n + BigInt(++next)) };
    },
    put: async (path: string, options: { body: { name: string }[] }) => {
      sets.push({ path, names: options.body.map(c => c.name) });
      if (state.failPut-- > 0) throw Object.assign(new Error(), { status: state.status });
    },
  } as never, { owner, bot, pace: 4, notify: async () => {}, report: text => { reports.push(text); }, ended: async () => true,
    decide: async ({ text }) => { decided.push(text); return false; },
    turn: async compose => {
      if (state.busy) return { busy: true };
      const prompt = compose(0);
      if (prompt) turns.push(prompt);
      return {};
    } });
  const chat = create();

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const replies: Reply[] = [], edits: string[] = [];
  Object.assign(client.rest, {
    post: async (_path: string, options: { body: Reply }) => {
      replies.push(options.body);
      state.during();
      if (state.lose) throw new Error("Lost receipt");
      return { interaction: { id: "1", type: 2 }, resource: { type: 4, message: message() } };
    },
    get: async () => message(),
    patch: async (_path: string, options: { body: { content: string } }) => { edits.push(options.body.content); return message(); },
  });
  const message = () => ({ id: "940000000000000" + String(100 + replies.length), channel_id: lobby, type: 20, content: "",
    author: { id: bot, username: "helper", bot: true }, attachments: [], embeds: [], mentions: [], mention_roles: [],
    timestamp: new Date().toISOString(), edited_timestamp: null, tts: false, pinned: false, mention_everyone: false });
  (client.guilds as any)._add({ id: server, name: "Test", channels: [{ id: lobby, type: 0, name: "lobby", permission_overwrites: [] }],
    threads: [], members: [], roles: [], emojis: [], stickers: [] });
  let handled: Promise<void> = Promise.resolve();
  client.on(Events.InteractionCreate, event => {
    if (event.isChatInputCommand()) handled = onCommand(event, { db, chat, owner, bot });
  });
  const user = (id: string, isBot = false) => ({ id, username: "u" + id.at(-1), global_name: null, discriminator: "0", avatar: null, bot: isBot });
  const member = { nick: "Nick", roles: [], joined_at: new Date().toISOString(), deaf: false, mute: false, flags: 0, permissions: "8" };
  // Resolves to what the user saw.
  const run = async (data: object, { user: id = guest, guild = server, channel = lobby, permissions = everything, bot: isBot }: Raw = {}) => {
    const before = replies.length;
    (client as any).actions.InteractionCreate.handle({ id: "970000000000000001", application_id: bot, type: 2, token: "synthetic", version: 1,
      guild_id: guild, channel: { id: channel, type: channel === thread ? 11 : 0, guild_id: guild, name: "x", parent_id: lobby },
      member: { ...member, user: user(id, isBot) }, app_permissions: String(permissions), locale: "en-US", entitlements: [],
      authorizing_integration_owners: {}, context: 0, attachment_size_limit: 1, data: { id: "980000000000000001", type: 1, ...data } });
    await handled;
    return replies[before]?.data;
  };
  const access = (action: string, who?: string, scope?: string, from: Raw = { user: owner }, present = true) => run({ name: "access", options: [
    { type: 1, name: action, options: who ? [{ type: 6, name: "user", value: who }, { type: 3, name: "scope", value: scope }] : [] }],
    ...(who ? { resolved: { users: { [who]: user(who, who === bot) }, members: present ? { [who]: member } : {} } } : {}) }, from);
  const summon = (prompt: string, from: Raw = {}, file = false) => run({ name: "summon", options: [
    { type: 3, name: "prompt", value: prompt }, ...(file ? [{ type: 11, name: "file", value: "990000000000000001" }] : [])],
    ...(file ? { resolved: { attachments: { "990000000000000001": { id: "990000000000000001", filename: "cat.png", size: 5,
      url: "https://cdn.discordapp.com/ephemeral-attachments/1/2/cat.png", proxy_url: "", content_type: "image/png" } } } } : {}) }, from);
  t.after(async () => {
    await chat.close();
    await client.destroy();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let ids = 0;
  const say = (author: string, content: string, extra: Partial<GuildEvent> = {}) => chat.receive({ id: String(945000000000000000n + BigInt(++ids)),
    type: 0, guild_id: server, channel_id: lobby, author: { id: author }, content, ...extra });
  const seen = (i: number) => JSON.parse(turns[i]!.slice(guidance.length));
  return { db, chat, create, reopen, turns, decided, posts, sets, reports, state, replies, edits, access, summon, say, seen };
}
async function until(ready: () => boolean) {
  for (let i = 0; i < 1500 && !ready(); i++) await sleep(2);
  assert.ok(ready(), "Timed out");
}
const hidden = (reply: Reply["data"] | undefined) => reply!.flags === 64;

test("only the owner can grant, per person, server and scope", async t => {
  const s = setup(t);
  assert.match((await s.access("grant", guest, "wake"))!.content, /off here/);
  await s.say(owner, "!guild on");
  await s.say(owner, "!guild on", { guild_id: other });
  // A Discord administrator is not the owner.
  for (const from of [admin, guest]) {
    for (const action of ["grant", "revoke"]) assert.match((await s.access(action, guest, "wake", { user: from }))!.content, /Only the coordinator's owner/);
    assert.match((await s.access("list", undefined, undefined, { user: from }))!.content, /Only the coordinator's owner/);
  }
  assert.equal(allowed(s.db, server, guest, "wake"), false);
  assert.match((await s.access("grant", bot, "wake"))!.content, /Choose a person/);
  assert.match((await s.access("grant", guest, "wake", { user: owner }, false))!.content, /Choose a person/);

  const granted = await s.access("grant", guest, "wake");
  assert.match(granted!.content, /can now summon/);
  assert.ok(hidden(granted));
  assert.deepEqual([allowed(s.db, server, guest, "wake"), allowed(s.db, server, guest, "media"), allowed(s.db, other, guest, "wake")], [true, false, false]);
  assert.deepEqual((["wake", "media"] as const).map(scope => allowed(s.db, server, owner, scope)), [true, true]);
  await s.access("grant", guest, "media");
  assert.match((await s.access("list"))!.content, new RegExp("^<@" + guest + "> .*(wake.*media|media.*wake)"));
  // Works for someone who left.
  assert.match((await s.access("revoke", guest, "wake", { user: owner }, false))!.content, /can no longer summon/);
  assert.deepEqual([allowed(s.db, server, guest, "wake"), allowed(s.db, server, guest, "media")], [false, true]);

  // Off suspends every grant, the owner's included, and a restart keeps them.
  await s.say(owner, "!guild off");
  assert.deepEqual([allowed(s.db, server, guest, "media"), allowed(s.db, server, owner, "wake")], [false, false]);
  await s.say(owner, "!guild on");
  assert.equal(allowed(s.db, server, guest, "media"), true);
  s.reopen({}).close();
  assert.equal(allowed(s.db, server, guest, "media"), false, "server chat is unavailable");
});

test("a summon always reaches the coordinator, in its own channel or thread", async t => {
  const s = setup(t);
  await s.say(owner, "!guild on");
  setAccess(s.db, server, guest, "wake", true);
  await s.say(guest, "ordinary chatter");
  await until(() => s.decided.length === 1);
  await sleep(20);
  assert.equal(s.turns.length, 0, "a grant leaves ordinary messages to the decider");

  const echo = await s.summon("hello @everyone", { channel: thread });
  assert.equal(echo!.content, "<@" + guest + ">\n>>> hello @everyone");
  assert.deepEqual(echo!.allowed_mentions, { parse: [] });
  assert.equal(echo!.flags, 4, "public");
  await until(() => s.turns.length === 1);
  assert.equal(s.decided.length, 1, "the decider was not asked");
  const turn = s.seen(0);
  assert.equal(turn.channel, thread);
  const [line] = turn.messages;
  assert.deepEqual([line.from, line.text, line.summon, turn.messages.length],
    [{ id: guest, name: "Nick", kind: "person" }, "hello @everyone", true, 1]);

  assert.equal(queuePost(s.db, line.id, "reply", "hi").status, "queued");
  await until(() => s.posts.length === 1);
  assert.equal(s.posts[0]!.path, "/channels/" + thread + "/messages");
  assert.equal(s.posts[0]!.body.message_reference.message_id, line.id);

  // Silence is still an option, and waiting chatter comes along as context.
  await s.summon("in the lobby", { user: owner });
  await until(() => s.turns.length === 2);
  assert.deepEqual(s.seen(1).messages.map((m: { text: string; summon?: true }) => [m.text, m.summon]),
    [["ordinary chatter", undefined], ["in the lobby", true]]);
  await sleep(30);
  assert.equal(s.posts.length, 1);
});

test("a refused summon stays private and reaches nobody", async t => {
  const s = setup(t);
  assert.match((await s.summon("x", { user: owner }))!.content, /off here/);
  await s.say(owner, "!guild on");
  setAccess(s.db, server, guest, "media", true);
  const refusals = [await s.summon("x"), await s.summon("x", { user: admin })];
  for (const reply of refusals) assert.match(reply!.content, /don't have access to summon/);
  setAccess(s.db, server, guest, "wake", true);
  setAccess(s.db, server, guest, "media", false);
  refusals.push(await s.summon("SECRET", {}, true));
  assert.match(refusals.at(-1)!.content, /share media/);
  refusals.push(await s.summon("SECRET", { permissions: everything & ~P.SendMessages }));
  refusals.push(await s.summon("SECRET", { channel: thread, permissions: everything & ~P.SendMessagesInThreads }));
  for (const reply of refusals.slice(-2)) assert.match(reply!.content, /can't post/);
  refusals.push(await s.summon("password: SECRET"));
  assert.match(refusals.at(-1)!.content, /contains a secret/);
  refusals.push(await s.summon("   "));
  for (const reply of refusals) {
    assert.ok(hidden(reply));
    assert.doesNotMatch(reply!.content, /SECRET/);
  }
  assert.equal(await s.summon("x", { bot: true }), undefined);
  await sleep(30);
  assert.equal(s.turns.length, 0);
});

test("a file needs both scopes and arrives marked as a command upload", async t => {
  const s = setup(t);
  await s.say(owner, "!guild on");
  for (const scope of ["wake", "media"] as const) setAccess(s.db, server, guest, scope, true);
  const events: GuildEvent[] = [], summon = s.chat.summon.bind(s.chat);
  s.chat.summon = event => { events.push(event); return summon(event); };
  await s.summon("look", {}, true);
  await until(() => s.turns.length === 1);
  assert.equal(s.seen(0).messages[0].files, 1);
  assert.deepEqual(events[0]!.attachments, [{ id: "990000000000000001", filename: "cat.png", size: 5, ephemeral: true,
    url: "https://cdn.discordapp.com/ephemeral-attachments/1/2/cat.png", content_type: "image/png" }]);
  // Losing media while Discord answers stops the whole summon.
  s.state.during = () => { setAccess(s.db, server, guest, "media", false); };
  await s.summon("again", {}, true);
  assert.equal(events.length, 1);
  assert.match(s.edits[0]!, /couldn't be sent/);
});

test("losing access or turning chat off during a summon stops it, a lost receipt doesn't", async t => {
  const s = setup(t);
  await s.say(owner, "!guild on");
  setAccess(s.db, server, guest, "wake", true);
  s.state.during = () => { setAccess(s.db, server, guest, "wake", false); };
  await s.summon("revoked");
  s.state.during = () => { void s.say(owner, "!guild off"); };
  await s.summon("off", { user: owner });
  await s.say(owner, "!guild on");
  s.state.during = () => { void s.say(owner, "!guild off"); void s.say(owner, "!guild on"); };
  await s.summon("off and on", { user: owner });
  assert.equal(s.edits.length, 3);
  // Both at once: Discord's answer is lost and access is gone.
  setAccess(s.db, server, guest, "wake", true);
  s.state.during = () => { setAccess(s.db, server, guest, "wake", false); };
  s.state.lose = true;
  await s.summon("lost and revoked");
  assert.equal(s.edits.length, 4);
  s.state.during = () => {};
  await sleep(30);
  assert.equal(s.turns.length, 0);
  await s.summon("still here", { user: owner });
  await until(() => s.turns.length === 1);
});

test("mentions can't push out a waiting summon, and too many summons are refused", async t => {
  const s = setup(t);
  await s.say(owner, "!guild on");
  s.state.busy = true;
  await s.summon("first", { user: owner });
  for (let i = 0; i < 40; i++) await s.say(guest, "spam " + i, { mentions: [{ id: bot }] });
  for (let i = 0; i < 11; i++) await s.summon("more " + i, { user: owner });
  const refused = await s.summon("too many", { user: owner });
  assert.match(refused!.content, /Too many/);
  assert.ok(hidden(refused));
  s.state.busy = false;
  await until(() => s.turns.length === 1);
  const { messages } = s.seen(0);
  assert.equal(messages.length, 24);
  assert.equal(messages.filter((m: { summon?: true }) => m.summon).length, 12);
  assert.ok(messages.some((m: { text: string }) => m.text === "first"));
  await s.summon("room again", { user: owner });
  await until(() => s.turns.length === 2);
});

test("commands exist only in servers that are on", async t => {
  const s = setup(t);
  await sleep(10);
  assert.equal(s.sets.length, 0);
  await s.say(owner, "!guild on");
  await until(() => s.sets.length === 1);
  const path = "/applications/" + bot + "/guilds/" + server + "/commands";
  assert.deepEqual(s.sets[0], { path, names: ["summon", "access"] });
  s.state.failPut = 1; // Retried.
  await s.say(owner, "!guild off");
  await until(() => s.sets.length === 3);
  assert.deepEqual(s.sets[2], { path, names: [] });
  Object.assign(s.state, { failPut: 1, status: 403 });
  await s.say(owner, "!guild on");
  await until(() => s.reports.length === 1);
  assert.deepEqual(s.reports, ["Server commands not updated"]);
  assert.equal(s.sets.length, 4);
  Object.assign(s.state, { failPut: 1 });
  // Removal keeps failing. A restart finishes it, and registers what is on.
  await s.say(owner, "!guild off");
  await until(() => s.sets.length === 5);
  s.sets.length = 0;
  s.db.prepare("INSERT INTO guilds VALUES (?,1)").run(other);
  const second = s.create();
  t.after(() => second.close());
  await until(() => s.sets.length === 2);
  assert.deepEqual(s.sets.map(set => [set.path === path, set.names.length]), [[true, 0], [false, 2]]);
  assert.ok(commands.every(c => c.contexts?.length === 1 && c.contexts[0] === 0), "never in DMs");
});
