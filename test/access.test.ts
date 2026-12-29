import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client, Events, GatewayIntentBits } from "discord.js";
import { allowed, commands, onCommand, setAccess } from "../src/access.js";
import { openStore, policy } from "../src/continuity.js";
import { GuildChat, guidance, queuePost, recentPosts, type GuildEvent } from "../src/guild.js";

// Everything here is invented. Raw interactions go through the real discord.js
// parser. Only its network calls, the decider and the model turn are replaced.
const server = "900000000000000001", other = "900000000000000002", lobby = "910000000000000001", thread = "910000000000000002";
const bot = "920000000000000001", role = "925000000000000001";
const pal = "920000000000000002"; // Another bot.
const owner = "930000000000000001", guest = "930000000000000002", admin = "930000000000000003";

function setup(t: TestContext, decider?: "yes" | "no") {
  const dir = mkdtempSync(join(tmpdir(), "access-"));
  const file = join(dir, "conversation.sqlite");
  const profile = { userId: owner, dmChannelId: "950000000000000001", project: "test", bot };
  const reopen = (env: NodeJS.ProcessEnv) => openStore(file, "test", profile, policy(env));
  const db = reopen({ COORDINATOR_GUILDS: "true" });
  const turns: string[] = [], decided: string[][] = [], posts: string[] = [];
  const sets: { path: string; names: string[] }[] = [], reports: string[] = [];
  const state = { busy: false, failPut: 0, status: 500, deciding: () => {} };
  let next = 0;
  const create = () => new GuildChat(db, {
    get: async () => ({}), patch: async () => ({}), delete: async () => ({}),
    post: async (path: string) => { posts.push(path); return { id: String(960000000000000000n + BigInt(++next)) }; },
    put: async (path: string, options: { body: { name: string }[] }) => {
      sets.push({ path, names: options.body.map(c => c.name) });
      if (state.failPut-- > 0) throw Object.assign(new Error(), { status: state.status });
    },
  } as never, { owner, bot, pace: 4, role: guild => guild === server ? role : undefined,
    notify: async () => {}, report: text => { reports.push(text); }, ended: async () => true,
    decide: decider && (async (current, recent) => {
      decided.push([...recent, current].map(s => s.text));
      state.deciding();
      return decider === "yes";
    }),
    turn: async compose => {
      if (state.busy) return { busy: true };
      const prompt = compose(0);
      if (prompt) turns.push(prompt);
      return {};
    } });
  const chat = create();

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const replies: { content: string; flags?: number }[] = [];
  Object.assign(client.rest, { post: async (_path: string, options: { body: any }) => { replies.push(options.body.data ?? options.body); return { id: "1", channel_id: thread }; } });
  let handled: Promise<void> = Promise.resolve();
  client.on(Events.InteractionCreate, event => {
    if (event.isChatInputCommand()) handled = onCommand(event, { db, chat, owner, bot });
  });
  const user = (id: string) => ({ id, username: "u", global_name: null, discriminator: "0", avatar: null, bot: id === bot || id === pal });
  // Everyone here is a Discord administrator.
  const member = { nick: "Nick", roles: [], joined_at: new Date().toISOString(), deaf: false, mute: false, flags: 0, permissions: "8" };
  // Resolves to what the user saw.
  const access = async (action: string, who?: string, scope?: string, from = owner, present = true, messages = 1) => {
    const before = replies.length;
    (client as any).actions.InteractionCreate.handle({ id: "970000000000000001", application_id: bot, type: 2, token: "synthetic", version: 1,
      guild_id: server, channel: { id: thread, type: 11, guild_id: server, name: "x", parent_id: lobby },
      member: { ...member, user: user(from) }, app_permissions: "0", locale: "en-US", entitlements: [],
      authorizing_integration_owners: {}, context: 0, attachment_size_limit: 1, data: { id: "980000000000000001", type: 1, name: "access", options: [
        { type: 1, name: action, options: who ? [{ type: 6, name: "user", value: who }, { type: 3, name: "scope", value: scope }] : [] }],
        ...(who ? { resolved: { users: { [who]: user(who) }, members: present ? { [who]: member } : {} } } : {}) } });
    await handled;
    const shown = replies.slice(before);
    assert.deepEqual(shown.map(r => r.flags), Array(messages).fill(64), "only they can see it");
    return shown.map(r => r.content).join("\n");
  };
  t.after(async () => {
    await chat.close();
    await client.destroy();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  let ids = 0;
  const say = async (author: string, content: string, extra: Partial<GuildEvent> = {}) => {
    const event = { id: String(945000000000000000n + BigInt(++ids)), type: 0, guild_id: server, channel_id: lobby,
      author: { id: author }, content, ...extra };
    await chat.receive(event);
    return event.id;
  };
  const texts = (i = turns.length - 1) => JSON.parse(turns[i]!.slice(guidance.length)).messages.map((m: { text: string }) => m.text);
  return { db, chat, create, reopen, turns, decided, posts, sets, reports, state, access, say, texts };
}
async function until(ready: () => boolean) {
  for (let i = 0; i < 1500 && !ready(); i++) await sleep(2);
  assert.ok(ready(), "Timed out");
}
const ping = { mentions: [{ id: bot }] };
const mine = { id: "1", type: 0, channel_id: lobby, content: "Earlier", author: { id: bot, bot: true } };

test("only the owner can grant, per person, server and scope", async t => {
  const s = setup(t);
  assert.match(await s.access("grant", guest, "wake"), /off here/);
  await s.say(owner, "!guild on");
  await s.say(owner, "!guild on", { guild_id: other });
  for (const from of [admin, guest]) {
    for (const action of ["grant", "revoke"]) assert.match(await s.access(action, guest, "wake", from), /Only the coordinator's owner/);
    assert.match(await s.access("list", undefined, undefined, from), /Only the coordinator's owner/);
  }
  assert.equal(allowed(s.db, server, guest, "wake"), false);
  assert.match(await s.access("grant", bot, "wake"), /Choose someone else/);
  assert.match(await s.access("grant", pal, "media"), /only have wake/);
  assert.equal(allowed(s.db, server, pal, "media"), false);
  assert.match(await s.access("grant", guest, "wake", owner, false), /Choose someone in/);

  assert.match(await s.access("grant", guest, "wake"), /can now wake/);
  assert.deepEqual([allowed(s.db, server, guest, "wake"), allowed(s.db, server, guest, "media"), allowed(s.db, other, guest, "wake")], [true, false, false]);
  assert.deepEqual((["wake", "media"] as const).map(scope => allowed(s.db, server, owner, scope)), [true, true]);
  await s.access("grant", guest, "media");
  assert.match(await s.access("list"), new RegExp("^<@" + guest + "> .*(wake.*media|media.*wake)"));
  // Works for someone who left.
  assert.match(await s.access("revoke", guest, "wake", owner, false), /can no longer wake/);
  assert.deepEqual([allowed(s.db, server, guest, "wake"), allowed(s.db, server, guest, "media")], [false, true]);

  // Off suspends every grant, the owner's included, and a restart keeps them.
  await s.say(owner, "!guild off");
  assert.deepEqual([allowed(s.db, server, guest, "media"), allowed(s.db, server, owner, "wake")], [false, false]);
  await s.say(owner, "!guild on");
  assert.equal(allowed(s.db, server, guest, "media"), true);
  s.reopen({}).close();
  assert.equal(allowed(s.db, server, guest, "media"), false, "server chat is unavailable");
});

for (const decider of [undefined, "yes", "no"] as const) {
  test("only people with wake access can wake the coordinator directly, decider: " + decider, async t => {
    const s = setup(t, decider);
    await s.say(owner, "!guild on");
    // It has posted here before.
    await s.say(owner, "start", ping);
    await until(() => s.turns.length === 1);
    const asked = String(s.db.prepare("SELECT message FROM guild_messages").get()!.message);
    queuePost(s.db, asked, "reply", "Earlier");
    await until(() => recentPosts(s.db).length === 1);
    const post = String(recentPosts(s.db)[0]!.message);

    const file = [{ id: "1", filename: "a.png", size: 1, url: "x" }];
    const direct: Partial<GuildEvent>[] = [ping, { mention_roles: [role] }, { ...ping, attachments: file },
      { type: 19, referenced_message: mine, ...ping }, { type: 19, referenced_message: mine }, // Reply ping on and off.
      { type: 19, message_reference: { message_id: post } }, { type: 19, referenced_message: null, message_reference: { message_id: post } }];
    setAccess(s.db, server, guest, "media", true);
    setAccess(s.db, other, guest, "wake", true); // Neither helps here.
    const ids: string[] = [];
    for (const channel_id of [lobby, thread]) {
      for (const extra of direct) ids.push(await s.say(guest, "UNGRANTED", { ...extra, channel_id }));
      ids.push(await s.say(guest, "", { ...ping, attachments: file, channel_id }));
      ids.push(await s.say(owner, "UNGRANTED webhook", { ...ping, webhook_id: "1", channel_id }));
      ids.push(await s.say(owner, "UNGRANTED bot", { ...ping, author: { id: pal, bot: true }, channel_id }));
    }
    await sleep(40);
    assert.equal(s.turns.length, 1);
    assert.deepEqual(s.decided, [], "not even the decider sees them");
    for (const id of ids) assert.equal(queuePost(s.db, id, "reply", "x").status, "refused");

    // They don't ride along with a message that does wake it.
    await s.say(owner, "from the owner", ping);
    await until(() => s.turns.length === 2);
    assert.deepEqual(s.texts(), ["from the owner"]);

    setAccess(s.db, server, guest, "wake", true);
    for (const [i, extra] of direct.entries()) {
      await s.say(guest, "granted " + i, { ...extra, channel_id: i % 2 ? thread : lobby });
      await until(() => s.turns.length === 3 + i);
      assert.deepEqual(s.texts(), ["granted " + i]);
      assert.equal(JSON.parse(s.turns.at(-1)!.slice(guidance.length)).channel, i % 2 ? thread : lobby);
    }
    assert.deepEqual(s.decided, []);

    // A grant changes nothing about their ordinary messages.
    const before = s.turns.length;
    await s.say(guest, "ordinary");
    if (decider) await until(() => s.decided.length === 1);
    if (decider === "no") await sleep(30);
    else await until(() => s.turns.length === before + 1);
    assert.equal(s.turns.length, before + (decider === "no" ? 0 : 1));

    // Off stops even a granted mention.
    const last = s.turns.length;
    await s.say(owner, "!guild off");
    await s.say(guest, "while off", ping);
    await s.say(owner, "while off", ping);
    await sleep(30);
    assert.equal(s.turns.length, last);
  });
}

test("another bot wakes the coordinator directly only while the owner allows it", async t => {
  const s = setup(t, "no");
  await s.say(owner, "!guild on");
  const author = { id: pal, bot: true }, direct = [ping, { type: 19, referenced_message: mine, ...ping }, { type: 19, referenced_message: mine }];
  const all = async (text: string, extra: Partial<GuildEvent> = {}) => { for (const d of direct) await s.say(pal, text, { author, ...d, ...extra }); };
  await all("denied by default");
  await sleep(30);
  assert.deepEqual([s.turns.length, s.decided.length], [0, 0]);

  assert.match(await s.access("grant", pal, "wake"), /can now wake/);
  for (const [i, d] of direct.entries()) {
    await s.say(pal, "granted " + i, { author, ...d });
    await until(() => s.turns.length === i + 1);
    assert.deepEqual(s.texts(), ["granted " + i]);
    assert.equal(JSON.parse(s.turns[i]!.slice(guidance.length)).messages[0].from.kind, "bot");
  }
  await s.say(pal, "", { author, type: 19, referenced_message: mine }); // Only an embed.
  await until(() => s.turns.length === 4);
  await s.say(pal, "", { author });
  await s.say(pal, "", { author, type: 19 }); // An embed again, and Discord leaves out the parent.
  await until(() => s.turns.length === 5);
  await all("same ID through a webhook", { webhook_id: "1" });
  await all("another server", { guild_id: other });
  await s.say(pal, "ordinary", { author });
  await until(() => s.decided.length === 1);
  assert.deepEqual(s.decided, [["ordinary"]], "ordinary bot messages still go to the decider");

  s.state.busy = true;
  await all("waiting");
  await sleep(20);
  assert.match(await s.access("revoke", pal, "wake"), /can no longer wake/);
  await all("after the revoke");
  s.state.busy = false;
  await sleep(40);
  assert.equal(s.turns.length, 5);
});

test("a revoke drops waiting mentions but not the ordinary messages around them", async t => {
  const s = setup(t);
  await s.say(owner, "!guild on");
  setAccess(s.db, server, guest, "wake", true);
  s.state.busy = true;
  await s.say(admin, "feed", { webhook_id: "1" });
  await s.say(guest, "revoked one", ping);
  await sleep(20);
  await s.access("revoke", guest, "wake");
  await s.access("grant", guest, "wake"); // Doesn't bring it back.
  s.state.busy = false;
  await sleep(40);
  assert.equal(s.turns.length, 0, "the background feed alone doesn't wake it");

  s.state.busy = true;
  for (let i = 0; i < 12; i++) await s.say(guest, "revoked " + i, ping);
  await sleep(20);
  await s.access("revoke", guest, "wake");
  await s.say(admin, "ordinary"); // The revoked mentions can't push it out.
  s.state.busy = false;
  await until(() => s.turns.length === 1);
  assert.deepEqual(s.texts(), ["ordinary"]);
});

test("a pushed out ordinary message can't leave a wake behind", async t => {
  const s = setup(t);
  await s.say(owner, "!guild on");
  setAccess(s.db, server, guest, "wake", true);
  s.state.busy = true;
  await s.say(admin, "ordinary");
  await s.say(admin, "feed", { webhook_id: "1" });
  for (let i = 0; i < 11; i++) await s.say(guest, "revoked " + i, ping);
  await sleep(20);
  await s.access("revoke", guest, "wake");
  s.state.busy = false;
  await sleep(40);
  assert.equal(s.turns.length, 0);
});

test("a reply to an unknown message counts as one to the coordinator", async t => {
  const s = setup(t, "no");
  await s.say(owner, "!guild on");
  const reply = { type: 19, message_reference: { message_id: "960000000000000999" } };
  await s.say(guest, "maybe to it", reply); // Its receipt may not have arrived yet.
  await s.say(guest, "deleted", { ...reply, referenced_message: null });
  await sleep(30);
  assert.deepEqual([s.decided, s.turns.length], [[], 0]);
  await s.say(guest, "to a person", { ...reply, referenced_message: { ...mine, author: { id: admin } } });
  await until(() => s.decided.length === 1);
  await s.say(owner, "unclear", reply);
  await until(() => s.turns.length === 1);
  assert.deepEqual([s.texts(), s.decided.length], [["to a person", "unclear"], 1]);
});

test("a dropped message isn't quoted in someone else's reply", async t => {
  const s = setup(t);
  await s.say(owner, "!guild on");
  const said = { type: 0, channel_id: lobby, content: "HIDDEN", author: { id: guest } };
  const reply = (parent: object) => s.say(admin, "reply", { type: 19, referenced_message: { id: "2", ...said, ...parent } });
  const quotes = () => JSON.parse(s.turns.at(-1)!.slice(guidance.length)).messages.map((m: { replyTo?: { text: string } }) => m.replyTo?.text);
  s.state.busy = true;
  await reply(ping);
  await reply({ mention_roles: [role] });
  await reply({ type: 19, message_reference: { message_id: "3" } }); // Discord never says whose message a quoted reply answers.
  await reply({ content: "to the room" });
  s.state.busy = false;
  await until(() => s.turns.length === 1);
  assert.deepEqual(quotes(), [undefined, undefined, undefined, "to the room"]);

  // Between people, a reply the coordinator saw is quoted as before.
  const seen = await s.say(guest, "HIDDEN", { type: 19, referenced_message: { ...mine, author: { id: admin } } });
  await reply({ id: seen, type: 19 });
  await until(() => s.turns.length === 2);
  assert.deepEqual(quotes(), [undefined, "HIDDEN"].map((q, i) => i ? q : "Earlier"));

  // A later grant doesn't open up a message that was dropped, denied or revoked.
  const denied = await s.say(guest, "HIDDEN", ping);
  await s.access("grant", guest, "wake");
  s.state.busy = true;
  await reply({ id: denied, ...ping });
  const id = await s.say(guest, "HIDDEN", ping);
  await reply({ id, ...ping });
  assert.equal(queuePost(s.db, id, "react", "👍").status, "queued");
  await s.access("revoke", guest, "wake");
  assert.equal(queuePost(s.db, id, "reply", "x").status, "refused");
  await s.access("grant", guest, "wake");
  await reply({ id, ...ping });
  s.state.busy = false;
  await until(() => s.turns.length === 3);
  assert.deepEqual(quotes(), [undefined, undefined, undefined]);
  assert.deepEqual(s.texts(), ["reply", "reply", "reply"]);

  // The quoted message was pushed out before the revoke.
  s.state.busy = true;
  const early = await s.say(guest, "HIDDEN", ping);
  await s.say(owner, "quotes it", { type: 19, referenced_message: { id: early, ...said, ...ping }, ...ping });
  for (let i = 0; i < 23; i++) await s.say(owner, "more", ping);
  await s.access("revoke", guest, "wake");
  s.state.busy = false;
  await until(() => s.turns.length === 4);
  assert.equal(s.texts()[0], "quotes it");
  assert.doesNotMatch(s.turns[3]!, /HIDDEN/);
});

test("a revoke also drops a waiting reply that only later proves to be to the coordinator", async t => {
  const s = setup(t);
  await s.say(owner, "!guild on");
  await s.access("grant", guest, "wake");
  s.state.busy = true;
  await s.say(guest, "revoked", { type: 19, message_reference: { message_id: "960000000000000999" } });
  await sleep(20);
  s.db.prepare("INSERT INTO guild_posts VALUES ('960000000000000999',?,?,'1',1)").run(server, lobby); // The late receipt.
  await s.access("revoke", guest, "wake");
  s.state.busy = false;
  await sleep(40);
  assert.equal(s.turns.length, 0);
  await s.say(admin, "ordinary");
  await until(() => s.turns.length === 1);
  assert.deepEqual(s.texts(), ["ordinary"]);
});

test("the access list shows everyone", async t => {
  const s = setup(t);
  await s.say(owner, "!guild on");
  for (let i = 100; i < 185; i++) setAccess(s.db, server, "930000000000000" + i, "wake", true);
  assert.equal((await s.access("list", undefined, undefined, owner, true, 3)).match(/<@/g)!.length, 85);
});

test("the decider still judges ordinary messages left behind by a revoke", async t => {
  const s = setup(t, "no");
  await s.say(owner, "!guild on");
  setAccess(s.db, server, guest, "wake", true);
  s.state.busy = true;
  await s.say(guest, "revoked", ping);
  await s.say(admin, "ordinary");
  await sleep(20);
  await s.access("revoke", guest, "wake");
  s.state.busy = false;
  await until(() => s.decided.length === 1);
  await sleep(30);
  assert.deepEqual([s.decided, s.turns.length], [[["ordinary"]], 0]);
});

test("a message that arrives while the decider says no is still judged", async t => {
  const s = setup(t, "no");
  await s.say(owner, "!guild on");
  s.state.deciding = () => { s.state.deciding = () => {}; void s.say(admin, "second"); };
  await s.say(admin, "first");
  await until(() => s.decided.length === 2);
  assert.deepEqual(s.decided, [["first"], ["first", "second"]]);
});

test("the command exists only in servers that are on", async t => {
  const s = setup(t);
  await sleep(10);
  assert.equal(s.sets.length, 0);
  await s.say(owner, "!guild on");
  await until(() => s.sets.length === 1);
  const path = "/applications/" + bot + "/guilds/" + server + "/commands";
  assert.deepEqual(s.sets[0], { path, names: ["access"] });
  s.state.failPut = 1; // Retried.
  await s.say(owner, "!guild off");
  await until(() => s.sets.length === 3);
  assert.deepEqual(s.sets[2], { path, names: [] });
  Object.assign(s.state, { failPut: 1, status: 403 });
  await s.say(owner, "!guild on");
  await until(() => s.reports.length === 1);
  assert.deepEqual(s.reports, ["Server commands not updated"]);
  // Removal fails too. A restart finishes it, and registers what is on.
  s.state.failPut = 1;
  await s.say(owner, "!guild off");
  await until(() => s.sets.length === 5);
  s.sets.length = 0;
  s.db.prepare("INSERT INTO guilds VALUES (?,1)").run(other);
  const second = s.create();
  t.after(() => second.close());
  await until(() => s.sets.length === 2);
  assert.deepEqual(s.sets.map(set => [set.path === path, set.names.length]), [[true, 0], [false, 1]]);
  assert.ok(commands.every(c => c.contexts?.length === 1 && c.contexts[0] === 0), "never in DMs");
});
