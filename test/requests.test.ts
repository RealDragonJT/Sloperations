import { active, cardActive } from "../src/activity.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { REST } from "discord.js";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { deliver, enqueue, openStore, policy, resting } from "../src/continuity.js";
import { Coordinator } from "../src/coordinator.js";
import { GuildChat, queuePost, type GuildEvent } from "../src/guild.js";
import { closeRequest, listRequests, openRequest, Requests, type Ask } from "../src/requests.js";
import { ResponseDenied } from "../src/t3.js";
import { Turns } from "../src/turns.js";

// Everything here is invented. Discord, T3 and the model are mocks. The bridge
// code, database and tool process are real.
const server = "900000000000000001", lobby = "910000000000000001", thread = "910000000000000002";
const bot = "920000000000000001", dm = "950000000000000001";
const owner = { id: "930000000000000001", username: "owner" };
const guest = { id: "930000000000000002", username: "guest`\n**Approved**" };

let next = 0;
const event = (author: GuildEvent["author"], content: string, extra: Partial<GuildEvent> = {}): GuildEvent =>
  ({ id: String(940000000000000000n + BigInt(++next)), guild_id: server, channel_id: lobby, author, content, type: 0, ...extra });
async function until(ready: () => boolean) {
  for (let i = 0; i < 1500 && !ready(); i++) await sleep(2);
  assert.ok(ready(), "Timed out");
}
type Card = { content: string; nonce: string; allowed_mentions: object; components: { components: { label: string; custom_id: string }[] }[] };

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "requests-")), file = join(dir, "conversation.sqlite");
  const profile = { userId: owner.id, dmChannelId: dm, project: "test", bot };
  const open = (env: NodeJS.ProcessEnv = { COORDINATOR_GUILDS: "true" }) => openStore(file, "test", profile, policy(env));
  const db = open();
  const notices: string[] = [], reports: string[] = [], replies: string[] = [];
  const turns: { id: string; prompt: string }[] = [];
  const host = { pending: 0, down: false, refuse: 0, deny: false, hold: false, attempts: 0, gate: undefined as Promise<void> | undefined };
  const api = () => new Turns({
    queueDM: async (_, id, prompt) => {
      host.attempts++;
      await host.gate;
      if (host.deny) throw new ResponseDenied();
      if (host.refuse-- > 0) throw new Error("Lost contact");
      turns.push({ id, prompt });
      return { messageId: "m" + turns.length, runId: "r" + turns.length };
    },
    steerDM: async () => {},
    progress: async () => {
      if (host.down) throw new Error("T3 is restarting");
      return { active: undefined, pending: host.pending, runs: new Map(), messages: new Map() };
    },
    waitRun: async (_, runId) => ({ timedOut: false, status: "completed", runId, resultRunId: undefined }),
  }, async (_, run) => "Answer " + run, () => {}, { pace: 1, missing: 20 });
  const talk = () => new Coordinator(file, { ...profile, provider: "p", model: "m", compact: true, eventsReady: () => true, turns: api() },
    async () => { notices.push("CLI used"); throw new Error(); });
  const coordinator = talk();
  db.prepare("INSERT INTO conversation VALUES (?,?,?,?)").run(owner.id, dm, "test", "chat");

  const posts: Card[] = [], patches: { path: string; body: Card }[] = [];
  const discord = { fail: 0 };
  const rest = {
    get: async (path: string) => path.endsWith(thread) ? { type: 11, parent_id: lobby } : { type: 0, parent_id: "category" },
    post: async (_: string, { body }: { body: Card }) => {
      const known = posts.findIndex(p => p.nonce === body.nonce);
      const at = known >= 0 ? known : posts.push(body) - 1;
      if (discord.fail-- > 0) throw Object.assign(new Error(), { status: 502 });
      return { id: String(960000000000000000n + BigInt(at)) };
    },
    patch: async (path: string, { body }: { body: Card }) => { patches.push({ path, body }); return {}; },
  };
  const chat = new GuildChat(db, { put: async () => ({}) } as never, { owner: owner.id, bot, turn: async () => ({}), ended: async () => true,
    notify: async () => {}, report: text => { reports.push(text); }, parent: id => id === thread ? lobby : undefined, off: () => live.at(-1)?.recheck(), pace: 100000 });
  const live: Requests[] = [];
  const create = (store = db, to = coordinator, via: unknown = rest, pace = 3) => {
    live.push(new Requests(store, via as never, { ...profile, hold: () => host.hold, pace,
    warn: (id, text) => { notices.push(text); enqueue(store, "request#" + id, "task", text); }, report: text => { reports.push(text); },
    tell: (id, compose, accepted) => to.decided(id, compose, accepted, async text => { replies.push(text); }) }));
    return live.at(-1)!;
  };
  const requests = create();
  const closers: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    for (const close of closers) await close();
    await requests.close();
    await chat.close();
    await coordinator.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await chat.receive(event(owner, "!guild on"));

  const press = async (custom: string, extra: object = {}) => {
    const shown: Card[] = [];
    const card = db.prepare("SELECT card FROM guild_requests WHERE id=?").get(custom.split(":")[1]!)?.card;
    const message = { id: card ?? "969999999999999999", author: { id: bot }, webhookId: null };
    await requests.click({ isButton: () => true, customId: custom, applicationId: bot, guildId: null, channelId: dm,
      user: owner, message, update: async (body: Card) => { shown.push(body); }, ...extra } as never);
    return shown[0];
  };
  const ask = async (extra: Partial<Ask> = {}, from: Partial<GuildEvent> = {}, author: GuildEvent["author"] = guest) => {
    const said = event(author, "please?", from);
    await chat.receive(said);
    const made = openRequest(db, { message: said.id, kind: "media", request: "Look at a photo", scope: "One photo, today", ...extra }) as
      { id: string; status: string };
    return { said, ...made };
  };
  const status = (id: string) => db.prepare("SELECT status FROM guild_requests WHERE id=?").get(id)?.status;
  return { file, db, open, chat, create, talk, requests, coordinator, closers, host, discord, posts, patches, turns, notices, reports, replies, press, ask, status };
}

test("owner messages cannot create approval cards, even if the coordinator tries", async t => {
  const s = await setup(t);
  assert.equal((await s.ask({}, {}, owner)).status, "refused");
  // Simulate a card queued by a companion still running the previous version.
  const legacy = await s.ask();
  s.db.prepare("UPDATE guild_requests SET asker=? WHERE id=?").run(JSON.stringify({ ...owner, kind: "owner" }), legacy.id);
  await s.requests.flush();
  assert.equal(s.status(legacy.id), "withdrawn");
  assert.deepEqual(s.posts, []);
  assert.equal((await s.ask({}, {}, { ...guest, username: owner.username })).status, "pending");
});

test("a request travels from a server thread to the owner's card and back with its source", async t => {
  const s = await setup(t);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["dist/src/companion-stdio.js", s.file, "test"] }));
  s.closers.push(() => client.close());
  const tool = async (name: string, args: Record<string, unknown> = {}) =>
    JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0]!.text);
  const said = event(guest, "can you look at my photo?", { channel_id: thread });
  await s.chat.receive(said);

  const args = { message: said.id, kind: "media", request: "Look at [a photo](https://x.test)\n**now**", scope: "One photo" };
  const made = await tool("guild_request", args);
  assert.deepEqual([made.status, made.asker.id, made.server, made.channel, made.message], ["pending", guest.id, server, thread, said.id]);
  assert.equal(made.threadIn, lobby, "the thread's channel is known at once");
  assert.equal((await tool("guild_request", args)).duplicate, true);
  await until(() => s.posts.length === 1);
  const [card] = s.posts as [Card];
  const lines = card.content.split("\n");
  assert.equal(lines.length, 5, "request text and names can't add lines");
  assert.ok(lines[1]!.startsWith("> Look at") && lines[1]!.includes("\\[a photo\\](") && !lines[1]!.includes(" **now"));
  assert.ok(lines[3]!.includes(`<@${guest.id}>`) && lines[3]!.includes(`<#${thread}> under <#${lobby}>`));
  assert.ok(lines[3]!.includes(`https://discord.com/channels/${server}/${thread}/${said.id}`));
  assert.deepEqual(card.allowed_mentions, { parse: [] });
  const [approve] = card.components[0]!.components;

  assert.equal((await tool("guild_reply", { message: said.id, text: "I'll ask" })).status, "queued");
  assert.equal((await tool("guild_reply", { message: said.id, text: "early", request: made.id })).status, "refused");
  const shown = await s.press(approve!.custom_id);
  assert.match(shown!.content, /Approved/);
  assert.deepEqual(shown!.components, []);
  await until(() => s.replies.length === 1);
  assert.equal(s.turns.length, 1);
  const { prompt } = s.turns[0]!;
  assert.match(prompt, /^\[Owner decision · server request card\]\nThe owner pressed Approve/);
  const linked = JSON.parse(prompt.slice(prompt.indexOf("\n{") + 1));
  assert.deepEqual([linked.id, linked.status, linked.scope, linked.asker.id, linked.channel, linked.threadIn, linked.message],
    [made.id, "approved", "One photo", guest.id, thread, lobby, said.id]);

  // One follow-up in the original place, and nothing beyond it.
  const follow = { message: said.id, text: "Sure", request: made.id };
  assert.equal((await tool("guild_reply", follow)).status, "queued");
  assert.equal((await tool("guild_reply", follow)).status, "refused");
  assert.equal(s.db.prepare("SELECT channel FROM guild_outbox WHERE id=?").get(said.id + ":reply:" + made.id)!.channel, thread);
  assert.equal((await tool("guild_requests"))[0].status, "approved");
  assert.equal((await tool("guild_request_close", { id: made.id })).status, "refused");
  await sleep(30);
  assert.equal(s.turns.length, 1, "told once");
});

test("only the owner's button in the owner's DM decides, and only once", async t => {
  const s = await setup(t);
  const { id } = await s.ask();
  await until(() => s.posts.length === 1);
  const yes = "gr:" + id + ":approve";
  for (const wrong of [{ user: guest }, { user: { ...owner, bot: true } }, { guildId: server }, { channelId: lobby }, { applicationId: "1" },
    { message: { id: "1", author: guest, webhookId: null } }, { message: { id: "1", author: { id: bot }, webhookId: "1" } }]) {
    assert.equal(await s.press(yes, wrong), undefined);
  }
  for (const bad of ["gr:" + id + ":close", "gr:" + id, "gr:x:approve"]) assert.equal(await s.press(bad), undefined);
  assert.equal(s.status(id), "pending");
  assert.match((await s.press("gr:" + "0".repeat(24) + ":approve"))!.content, /no longer active/);

  assert.match((await s.press("gr:" + id + ":deny"))!.content, /Denied/);
  assert.match((await s.press(yes))!.content, /Denied/, "a late press can't flip it");
  await until(() => s.turns.length === 1);
  assert.match(s.turns[0]!.prompt, /pressed Deny/);
  await sleep(30);
  assert.equal(s.turns.length, 1);
});

test("several requests stay separate, and a revised, closed or expired card can't be approved", async t => {
  const s = await setup(t);
  const a = await s.ask({ request: "A" }), b = await s.ask({ request: "B" }), c = await s.ask({ request: "C" });
  assert.equal((await s.ask()).status, "refused", "one person can't fill the owner's DMs");
  await until(() => s.posts.length === 3);
  const revised = openRequest(s.db, { message: a.said.id, kind: "media", request: "A", scope: "Smaller" }) as { id: string };
  assert.equal(s.status(a.id), "replaced");
  assert.equal(closeRequest(s.db, c.id).status, "closed");
  await until(() => s.posts.length === 4 && s.patches.length === 2);
  const cardOf = (id: string) => String(s.db.prepare("SELECT card FROM guild_requests WHERE id=?").get(id)!.card);
  assert.deepEqual(s.patches.map(p => p.path.split("/").at(-1)).sort(), [cardOf(a.id), cardOf(c.id)].sort());
  for (const r of [a, b, c, revised]) {
    assert.equal(s.posts[Number(BigInt(cardOf(r.id)) - 960000000000000000n)]!.nonce, r.id, "each card belongs to its own request");
  }
  assert.ok(s.patches.every(p => p.body.components.length === 0));
  assert.match((await s.press("gr:" + a.id + ":approve"))!.content, /Replaced/);
  assert.match((await s.press("gr:" + c.id + ":approve"))!.content, /Closed/);
  s.db.prepare("UPDATE guild_requests SET created=1 WHERE id=?").run(b.id);
  assert.match((await s.press("gr:" + b.id + ":approve"))!.content, /Expired|no longer active/);
  await sleep(20);
  assert.equal(s.turns.length, 0);
  await s.press("gr:" + revised.id + ":approve");
  await until(() => s.turns.length === 1);
  assert.match(s.turns[0]!.prompt, /Smaller/);
});

test("a DM reply to a card is a linked conversation, not a decision", async t => {
  const s = await setup(t);
  const { id } = await s.ask();
  await until(() => s.db.prepare("SELECT card FROM guild_requests WHERE id=?").get(id)!.card !== null);
  const reply = (to: string, extra: Partial<GuildEvent> = {}): GuildEvent => ({ ...event(owner, "yes, but only the first one"),
    type: 19, guild_id: undefined, channel_id: dm, message_reference: { message_id: to, channel_id: dm }, ...extra });
  assert.equal(s.requests.about(reply("960000000000000999")), undefined);
  assert.equal(s.requests.about(reply("960000000000000000", { type: 0 })), undefined);
  const said = reply("960000000000000000");
  const card = String(s.db.prepare("SELECT card FROM guild_requests WHERE id=?").get(id)!.card);
  assert.equal(card, said.message_reference!.message_id);
  await s.coordinator.receive(said, async text => { s.replies.push(text); }, s.requests.about(said));
  assert.match(s.turns[0]!.prompt, new RegExp("^\\[Owner DM · auto-reply\\][^]*pressed no button[^]*" + id + "[^]*\\nyes, but only the first one$"));
  assert.deepEqual(s.replies, ["Answer r1"]);
  assert.equal(s.status(id), "pending");
  const stranger = { ...said, id: "940000000000999999", author: guest };
  await s.coordinator.receive(stranger, async () => {}, s.requests.about(stranger));
  assert.equal(s.turns.length, 1);
});

test("turning server chat off withdraws open requests and undelivered decisions", async t => {
  const s = await setup(t);
  s.host.pending = 1; // A T3 question is open, so the decision has to wait.
  const a = await s.ask({ request: "A" }), b = await s.ask({ request: "B" });
  await until(() => s.posts.length === 2);
  await s.press("gr:" + a.id + ":approve");
  await sleep(20);
  assert.equal(s.turns.length, 0);
  await s.chat.receive(event(owner, "!guild off"));
  s.host.pending = 0;
  assert.deepEqual([s.status(a.id), s.status(b.id)], ["withdrawn", "withdrawn"]);
  assert.match((await s.press("gr:" + b.id + ":approve"))!.content, /Withdrawn/);
  assert.deepEqual(listRequests(s.db), []);
  assert.equal(openRequest(s.db, { message: a.said.id, kind: "media", request: "A", scope: "x" }).status, "refused");
  assert.equal(queuePost(s.db, a.said.id, "reply", "x", { request: a.id }).status, "refused");
  await sleep(20);
  assert.equal(s.turns.length, 0);
  // Removing the setting does the same for every server.
  await s.chat.receive(event(owner, "!guild on"));
  const c = await s.ask({ request: "C" });
  s.open({}).close();
  assert.equal(s.status(c.id), "withdrawn");
});

test("a server turn reaches only requests from its own channel", async t => {
  const s = await setup(t);
  const here = await s.ask({ request: "A" }), there = await s.ask({ request: "B" }, { channel_id: thread });
  s.db.prepare("INSERT INTO guild_turn VALUES (1,?,?,0,NULL)").run(server, lobby);
  assert.deepEqual(listRequests(s.db).map(r => r.id), [here.id]);
  assert.equal(closeRequest(s.db, there.id).status, "refused");
  assert.equal(openRequest(s.db, { message: there.said.id, kind: "general", request: "x", scope: "x" }).status, "refused");
  assert.equal(s.status(there.id), "pending");
});

test("outages delay a card or decision without repeating it, and a lost handover is reported", async t => {
  const s = await setup(t);
  s.discord.fail = 1; // Posted, but the receipt never arrives.
  s.host.hold = true;
  const a = await s.ask({ request: "A" });
  await sleep(20);
  assert.equal(s.posts.length, 0, "quiet hours hold the card");
  s.host.hold = false;
  await until(() => !!s.db.prepare("SELECT 1 FROM guild_requests WHERE id=? AND card IS NOT NULL").get(a.id));
  assert.equal(s.posts.length, 1);

  s.host.down = true;
  await s.press("gr:" + a.id + ":approve");
  await sleep(20);
  assert.deepEqual([s.turns.length, s.notices.length], [0, 0]);
  s.host.down = false;
  await until(() => s.replies.length === 1);
  assert.equal(s.turns.length, 1);

  const b = await s.ask({ request: "B" });
  s.host.refuse = 9;
  await s.press("gr:" + b.id + ":approve");
  await until(() => s.notices.length === 1);
  s.host.refuse = 0;
  await sleep(20);
  assert.deepEqual([s.turns.length, s.notices.length], [1, 1], "never sent twice");

  // The warning survives a Discord outage, and is delivered once.
  const sent: string[] = [];
  let broken = true;
  const discord = { edit: async () => {}, send: async (_: string, body: { content: string }) => {
    if (broken) throw new Error("Discord is down");
    sent.push(body.content);
    return { id: "1", content: "" };
  } };
  await assert.rejects(deliver(s.db, discord));
  broken = false;
  for (let i = 0; i < 2; i++) await deliver(s.db, discord, () => Date.now() + 60000);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /couldn't confirm[^]*> B$/);
});

test("a restart keeps waiting decisions and never repeats one T3 may have", async t => {
  const s = await setup(t);
  let release = () => {};
  s.host.gate = new Promise(resolve => { release = resolve; });
  s.closers.push(async () => { release(); await sleep(20); });
  const a = await s.ask({ request: "A" }), b = await s.ask({ request: "B" });
  await until(() => s.posts.length === 2);
  await s.press("gr:" + a.id + ":approve");
  await until(() => s.host.attempts === 1);
  // It dies here, with A submitted but not confirmed. B is decided while T3 is down.
  clearInterval((s.requests as unknown as { poll: NodeJS.Timeout }).poll);
  await s.press("gr:" + b.id + ":deny");
  // Older than the retention limit, but still undelivered.
  s.db.prepare("UPDATE guild_requests SET created=1 WHERE id=?").run(b.id);
  s.host.gate = undefined;
  const store = s.open(), coordinator = s.talk(), after = s.create(store, coordinator);
  s.closers.push(async () => { await after.close(); await coordinator.close(); store.close(); });
  await until(() => s.notices.length === 1 && s.turns.length === 1);
  assert.match(s.notices[0]!, /> A$/);
  assert.match(s.turns[0]!.prompt, /pressed Deny[^]*"request":"B"/);
  await sleep(20);
  assert.deepEqual([s.notices.length, s.turns.length], [1, 1]);
});

test("turning server chat off stops a decision that is being retried", async t => {
  const s = await setup(t);
  const { id } = await s.ask();
  let release = () => {};
  s.host.gate = new Promise(resolve => { release = resolve; });
  s.host.refuse = 1;
  await s.press("gr:" + id + ":approve");
  await until(() => s.host.attempts === 1);
  await s.chat.receive(event(owner, "!guild off"));
  release();
  await until(() => s.notices.length === 1);
  assert.deepEqual([s.host.attempts, s.turns.length], [1, 0]);
});

test("a refused grant never sends a decision through the CLI, which could answer a question", async t => {
  const s = await setup(t);
  const { id } = await s.ask();
  s.host.deny = true;
  await s.press("gr:" + id + ":approve");
  await until(() => s.notices.length === 1);
  assert.match(s.notices[0]!, /couldn't confirm/);
  assert.equal(s.turns.length, 0);

  // The owner's words about a card are held to the same rule.
  const other = await s.ask({ request: "B" });
  const cardOf = () => s.db.prepare("SELECT card FROM guild_requests WHERE id=?").get(other.id)!.card;
  await until(() => !!cardOf());
  const said = { ...event(owner, "yes"), type: 19, guild_id: undefined, channel_id: dm,
    message_reference: { message_id: String(cardOf()), channel_id: dm } };
  await assert.rejects(s.coordinator.receive(said, async () => {}, s.requests.about(said)));
  await s.chat.receive(event(owner, "!guild off"));
  const files = { ...said, id: event(owner, "").id, attachments: [{ id: "1" }] as never };
  const about = s.requests.about(files);
  assert.match(about!, /"status":"withdrawn"/);
  await assert.rejects(s.coordinator.receive(files, async () => {}, about));
  // Even when the bridge no longer knows the card, as after a restart without server chat.
  await assert.rejects(s.coordinator.receive({ ...files, id: event(owner, "").id }, async () => {}));
  assert.ok(!s.notices.includes("CLI used"));
});

test("revising back to approved wording asks again instead of reusing the old approval", async t => {
  const s = await setup(t);
  const once = await s.ask({ scope: "Once" });
  const again = (scope: string) => openRequest(s.db, { message: once.said.id, kind: "media", request: "Look at a photo", scope }) as
    { id: string; status: string; duplicate?: boolean };
  await s.press("gr:" + once.id + ":approve");
  assert.deepEqual([again("Once").id, again("Once").duplicate], [once.id, true]);
  const daily = again("Every day"), back = again("Once");
  assert.equal(s.status(daily.id), "replaced");
  assert.equal(back.status, "pending");
  assert.notEqual(back.id, once.id);
  await s.press("gr:" + back.id + ":approve");
  closeRequest(s.db, again("Every day").id);
  // The old approval was handed over later than that revision closed. Cleanup keeps both.
  s.db.prepare("UPDATE guild_requests SET created=1,decided=1,told=? WHERE message=?").run(Date.now(), once.said.id);
  s.db.prepare("UPDATE guild_requests SET told=0 WHERE message=? AND status='closed'").run(once.said.id);
  await s.requests.flush();
  assert.equal(again("Once").status, "pending", "a closed revision also ends the old approval");
});

test("off also stops a card discord.js is holding for a rate limit", async t => {
  const s = await setup(t);
  await s.requests.close();
  let sends = 0;
  const rest = new REST({ retries: 0, makeRequest: (async (url: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    if (!String(url).endsWith("/messages")) return Response.json({ type: 0 });
    sends++;
    return new Response(JSON.stringify({ retry_after: 0.1, global: false, message: "slow" }),
      { status: 429, headers: { "content-type": "application/json", "retry-after": "0.1" } });
  }) as never }).setToken("synthetic");
  const requests = s.create(s.db, s.coordinator, rest, 100000);
  s.closers.push(() => requests.close());
  const { id } = await s.ask();
  void requests.flush();
  await until(() => sends === 1);
  await s.chat.receive(event(owner, "!guild off"));
  await sleep(600);
  assert.deepEqual([sends, s.status(id), s.reports.length], [1, "withdrawn", 0]);
});

test("a late handover keeps its request for the turn it starts", async t => {
  const s = await setup(t);
  const { id, said } = await s.ask();
  s.host.pending = 1;
  await s.press("gr:" + id + ":approve");
  s.db.prepare("UPDATE guild_requests SET created=1,decided=2 WHERE id=?").run(id);
  s.host.pending = 0;
  await until(() => s.replies.length === 1);
  await sleep(20);
  assert.equal(queuePost(s.db, said.id, "reply", "Sure", { request: id }).status, "queued");
});

test("only the owner's answer makes an extra public reply available, once", async t => {
  const s = await setup(t);
  const reply = (r: { id: string; said: GuildEvent }) => queuePost(s.db, r.said.id, "reply", "x", { request: r.id }).status;
  const a = await s.ask({ request: "A" }), b = await s.ask({ request: "B" });
  assert.equal(closeRequest(s.db, a.id).status, "closed");
  assert.equal(reply(a), "refused", "closing its own request earns nothing");
  await until(() => !!s.db.prepare("SELECT card FROM guild_requests WHERE id=?").get(b.id)!.card);
  const card = String(s.db.prepare("SELECT card FROM guild_requests WHERE id=?").get(b.id)!.card);
  s.requests.about({ ...event(owner, "fine"), type: 19, message_reference: { message_id: card, channel_id: dm } });
  assert.equal(reply(b), "refused");
  closeRequest(s.db, b.id);
  assert.equal(reply(b), "queued");
  const c = await s.ask({ request: "C" });
  await until(() => !!s.db.prepare("SELECT card FROM guild_requests WHERE id=?").get(c.id)!.card);
  closeRequest(s.db, c.id);
  const late = String(s.db.prepare("SELECT card FROM guild_requests WHERE id=?").get(c.id)!.card);
  assert.ok(s.requests.about({ ...event(owner, "what was this?"), type: 19, message_reference: { message_id: late, channel_id: dm } }));
  assert.equal(reply(c), "refused", "a question after it closed settles nothing");
  s.db.exec("DELETE FROM guild_outbox");
  assert.equal(reply(b), "refused", "used once, even after the outbox is cleaned");
  const d = await s.ask({ request: "D" });
  s.db.prepare("UPDATE guild_requests SET discussed=1,created=? WHERE id=?").run(Date.now() - 73 * 3600000, d.id);
  assert.equal(closeRequest(s.db, d.id).status, "refused", "too late to close");
  assert.equal(reply(d), "refused");
});

test("request text can't disguise links or reorder the card", async t => {
  const s = await setup(t);
  await s.ask({ request: "[a](https://x.test/a_b) [Message](https://example.org) \\[c](https://y.test) \u202etxt <@1>" });
  await until(() => s.posts.length === 1);
  const line = s.posts[0]!.content.split("\n")[1]!;
  assert.equal(line, "> \\[a\\](https://x.test/a_b) \\[Message\\](https://example.org) \\\\\\[c\\](https://y.test)  txt \\<@1\\>");
});

test("a failed card update is repaired later", async t => {
  const s = await setup(t);
  const { id } = await s.ask();
  await until(() => s.posts.length === 1);
  await assert.rejects(s.press("gr:" + id + ":approve", { update: async () => { throw new Error("Unknown interaction"); } }));
  await until(() => s.patches.length === 1 && s.turns.length === 1);
  assert.match(s.patches[0]!.body.content, /Approved/);
});

test("a card whose receipt was lost is still recognised once its button is pressed", async t => {
  const s = await setup(t);
  s.discord.fail = 1e9;
  const { id } = await s.ask();
  await until(() => s.posts.length === 1);
  await s.chat.receive(event(owner, "!guild off"));
  assert.match((await s.press("gr:" + id + ":approve"))!.content, /Withdrawn/);
  assert.match(s.requests.about({ ...event(owner, "why?"), type: 19,
    message_reference: { message_id: "969999999999999999", channel_id: dm } })!, /"status":"withdrawn"/);
});

test("the longest card fits in a Discord message", async t => {
  const s = await setup(t);
  await s.ask({ request: "*".repeat(450), scope: "_".repeat(250) }, { channel_id: thread, member: { nick: "x".repeat(200) } });
  await until(() => s.posts.length === 1);
  assert.ok(s.posts[0]!.content.length <= 2000);
});

test("quiet hours are read from the owner's settings", async t => {
  const s = await setup(t);
  assert.equal(resting(s.db, Date.now(), false), false);
  s.open({ COORDINATOR_GUILDS: "true", COORDINATOR_QUIET_HOURS: "1-3" }).close();
  assert.equal(resting(s.db, Date.UTC(2026, 0, 1, 2), false), true);
  assert.equal(resting(s.db, Date.UTC(2026, 0, 1, 12), false), false);
});

test("owner guild activity releases held and new cards only in that channel during quiet hours", async t => {
  const s = await setup(t);
  s.host.hold = true;
  const other = "900000000000000002";
  await s.chat.receive(event(owner, "!guild on", { guild_id: other }));
  const held = await s.ask();
  const sibling = await s.ask({}, { channel_id: thread });
  const elsewhere = await s.ask({}, { guild_id: other });
  const now = Date.now();
  const snow = (offset = 0) => String((BigInt(now + offset - 1420070400000) << 22n) + BigInt(++next));
  await s.chat.receive(event(guest, "hi", { id: snow() }));
  await s.chat.receive(event({ ...owner, bot: true }, "bot", { id: snow() }));
  await s.chat.receive(event(owner, "hook", { id: snow(), webhook_id: "hook" }));
  await s.chat.receive(event(owner, "old", { id: snow(-600000) }));
  await s.chat.receive(event(owner, "future", { id: snow(600000) }));
  await s.chat.receive(event(owner, "click", { id: snow() }), true);
  await s.requests.flush();
  assert.equal(s.posts.length, 0);
  s.discord.fail = 1;
  const message = event(owner, "hey", { id: snow() });
  await s.chat.receive(message);
  await until(() => !!s.db.prepare("SELECT card FROM guild_requests WHERE id=?").get(held.id)?.card);
  await s.chat.receive(message);
  const fresh = await s.ask({}, {}, { ...guest, id: "930000000000000003" });
  await until(() => s.posts.length === 2);
  await s.requests.flush();
  assert.deepEqual(s.posts.map(p => p.nonce), [held.id, fresh.id]);
  assert.equal(active(s.db, Date.now(), true), false);
  assert.equal(cardActive(s.db, server, lobby, now + 599999), true);
  assert.equal(cardActive(s.db, server, lobby, now + 600000), false);
  assert.equal(cardActive(s.db, server, thread), false);
  assert.equal(cardActive(s.db, other, lobby), false);
  for (const id of [held.id, fresh.id, sibling.id, elsewhere.id]) assert.equal(s.status(id), "pending");
  assert.deepEqual(s.turns, []);
  await s.chat.receive(event(owner, "!guild off"));
  assert.equal(cardActive(s.db, server, lobby), false);
});

test("an owner activity window expiring during channel lookup keeps the card held", async t => {
  const s = await setup(t);
  await s.requests.close();
  s.host.hold = true;
  const snow = String(BigInt(Date.now() - 1420070400000) << 22n);
  await s.chat.receive(event(owner, "hi", { id: snow }));
  const { id } = await s.ask();
  let attempts = 0;
  const requests = s.create(s.db, s.coordinator, {
    get: async () => {
      s.db.exec("UPDATE owner_activity SET at=at-600001");
      return { type: 0 };
    },
    post: async () => { attempts++; return { id: "posted" }; },
  }, 100000);
  s.closers.push(() => requests.close());
  await requests.flush();
  assert.equal(attempts, 0);
  assert.equal(s.status(id), "pending");
  s.host.hold = false;
  await requests.flush();
  await requests.flush();
  assert.equal(attempts, 1);
});
