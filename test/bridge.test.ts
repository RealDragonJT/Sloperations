import type { Interaction } from "discord.js";
import { onControl } from "../src/interactions.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { Bridge, type Source } from "../src/bridge.js";
import { Inbox, Machine, owner, question, reply, ticket } from "../src/simulation.js";
import { T3 } from "../src/t3.js";

async function setup(t: TestContext) {
  const inbox = new Inbox();
  const machine = new Machine(120_000);
  const other = new Machine(120_000);
  const sources = new Map<string, Source>([
    ["first", { t3: machine.t3, shareQuestions: true }],
    ["second", { t3: other.t3, shareQuestions: true }],
  ]);
  const dir = mkdtempSync(join(tmpdir(), "sloperations-"));
  const file = join(dir, "state.sqlite");
  const start = () => new Bridge(file, owner, inbox, sources);
  const app = { bridge: start() };
  t.after(async () => {
    await app.bridge.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const sync = () => app.bridge.sync("first");
  const restart = async (offline?: (path: string) => void) => {
    await app.bridge.close();
    offline?.(file);
    app.bridge = start();
  };
  await sync();
  await app.bridge.sync("second");
  return { app, machine, other, inbox, sync, restart, sources, file };
}

test("local grace starts at the event, survives restart and sends once at two minutes", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 30_000 });
  const { machine, sync, restart, inbox } = await setup(t);
  const sends = t.mock.method(inbox, "send");
  machine.ask(ticket, new Date(0).toISOString());
  await sync();
  t.mock.timers.tick(89_999);
  await restart();
  machine.ask(ticket, new Date().toISOString());
  await sync();
  assert.equal(inbox.messages.size, 0);
  t.mock.timers.tick(1);
  await Promise.all([sync(), sync()]);
  await restart();
  await sync();
  assert.equal(sends.mock.callCount(), 1);
  assert.equal(inbox.messages.size, 1);
  assert.match(inbox.messages.get("1")!.content, /Which format/);
});

test("a quick T3 answer during grace leaves no DM and does not delay permission alerts", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { machine, sync, inbox, restart } = await setup(t);
  machine.ask(ticket, new Date().toISOString());
  machine.ask({ ...ticket, requestId: "permission", kind: "approval" }, new Date().toISOString());
  await sync();
  assert.match(inbox.messages.get("1")!.content, /permission/);
  machine.resolve();
  await restart();
  t.mock.timers.tick(180_000);
  await sync();
  assert.deepEqual([...inbox.messages.keys()], ["1"]);
  assert.equal(inbox.nonces.size, 1);
});

test("linked grace is per request and a stale snapshot never wakes a resolved DM", async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { app, machine, inbox, restart } = await setup(t);
  const second = { ...ticket, requestId: "second" };
  const scan = () => app.bridge.reconcile("first", [ticket, second]);
  machine.ask();
  await app.bridge.reconcile("first", [ticket]);
  t.mock.timers.tick(60_000);
  machine.ask(second);
  await scan();
  machine.resolve();
  await restart();
  t.mock.timers.tick(60_000);
  await scan();
  assert.equal(inbox.nonces.size, 0);
  t.mock.timers.tick(60_000);
  await scan();
  await scan();
  assert.equal(inbox.nonces.size, 1);
  assert.equal(await app.bridge.reply(reply("1", "1")), "accepted");
  assert.equal(machine.pending.size, 0);
});

test("a T3 answer during prompt lookup suppresses the DM before dispatch", async t => {
  const { machine, inbox, sync } = await setup(t);
  machine.ask();
  const read = machine.t3.read.bind(machine.t3);
  machine.t3.read = async key => {
    const q = await read(key);
    machine.resolve();
    return q;
  };
  await sync();
  assert.equal(inbox.nonces.size, 0);
});

test("a T3 answer during Discord delivery removes just that card immediately", async t => {
  const { machine, inbox, sync } = await setup(t);
  machine.ask({ ...ticket, requestId: "first" });
  await sync();
  const send = inbox.send.bind(inbox);
  inbox.send = async (...args) => {
    machine.resolve();
    return send(...args);
  };
  machine.ask();
  await sync();
  assert.equal(inbox.nonces.size, 2);
  assert.deepEqual([...inbox.messages.keys()], ["1"]);
});

test("a failed post-send pending check cannot repeat delivery after restart", async t => {
  const { machine, inbox, sync, restart } = await setup(t);
  const sends = t.mock.method(inbox, "send");
  const pending = machine.t3.isPending.bind(machine.t3);
  machine.t3.isPending = async key => {
    if (inbox.messages.size) throw new Error("offline");
    return pending(key);
  };
  machine.ask();
  await assert.rejects(sync(), AggregateError);
  await restart();
  machine.t3.isPending = pending;
  await sync();
  assert.equal(sends.mock.callCount(), 1);
  machine.resolve();
  await sync();
  assert.equal(inbox.messages.size, 0);
});

test("an unconfirmed delete retries after restart and tolerates an already missing card", async t => {
  const { machine, inbox, sync, restart, app } = await setup(t);
  machine.ask();
  await sync();
  machine.resolve();
  const remove = inbox.remove.bind(inbox);
  inbox.remove = async (...args) => {
    await remove(...args);
    throw new Error("lost delete receipt");
  };
  await assert.rejects(sync(), AggregateError);
  await restart();
  assert.equal(await app.bridge.reply(reply("1", "2")), "ignored");
  inbox.remove = remove;
  await sync();
  inbox.remove = async () => assert.fail("already closed");
  await sync();
  assert.equal(inbox.messages.size, 0);
  assert.equal(inbox.nonces.size, 1);
});

test("pre-upgrade DMs keep their original close behavior", async t => {
  const { machine, inbox, sync, restart } = await setup(t);
  machine.ask();
  await sync();
  await restart(path => {
    const db = new DatabaseSync(path);
    db.exec("ALTER TABLE tickets DROP COLUMN pendingSince; ALTER TABLE tickets DROP COLUMN discordAnswer");
    db.close();
  });
  machine.resolve();
  await sync();
  assert.match(inbox.messages.get("1")!.content, /Closed/);
});

test("a reply targets one exact request and competing replies cannot dispatch twice", async t => {
  const { app, machine, inbox, sync } = await setup(t);
  machine.ask();
  machine.ask();
  await sync();
  assert.equal(inbox.messages.size, 1);
  assert.match(inbox.messages.get("1")!.content, /2\. JSON/);
  assert.equal(await app.bridge.reply(reply("1", "3")), "invalid");
  assert.equal(await app.bridge.reply(reply("1", "other")), "invalid");
  assert.deepEqual(await Promise.all(["2", "1"].map(value => app.bridge.reply(reply("1", value)))),
    ["accepted", "ignored"]);
  assert.deepEqual(machine.answers, [{ format: "JSON" }]);
  assert.deepEqual(machine.calls.at(-1), {
    name: "t3_pending_request", arguments: {
      action: "respond", requestId: ticket.requestId, threadId: ticket.threadId, answers: { format: "JSON" },
    },
  });
  assert.match(inbox.messages.get("1")!.content, /Closed/);
});

test("custom numeric replies preserve the text unless they select a listed option", async t => {
  const { app, machine, sync } = await setup(t);
  machine.questions = [{ ...question, allowCustomAnswer: true }];
  machine.ask();
  await sync();
  assert.equal(await app.bridge.reply(reply("1", "42")), "accepted");
  machine.ask({ ...ticket, requestId: "another" });
  await sync();
  assert.equal(await app.bridge.reply(reply("2", "2")), "accepted");
  assert.deepEqual(machine.answers, [{ format: "42" }, { format: "JSON" }]);
});

test("same thread and request IDs from two machines remain isolated", async t => {
  const { app, machine, other, inbox, sync } = await setup(t);
  machine.ask();
  other.ask();
  await sync();
  await app.bridge.sync("second");
  assert.equal(inbox.messages.size, 2);
  await app.bridge.reply(reply("2", "1"));
  assert.deepEqual(other.answers, [{ format: "CSV" }]);
  assert.deepEqual(machine.answers, []);
});

test("an answer in T3 removes the DM even across restart and replay", async t => {
  const { app, machine, inbox, sync, restart } = await setup(t);
  machine.ask();
  await sync();
  await restart();
  machine.resolve();
  await sync();
  machine.ask();
  await sync();
  assert.equal(inbox.messages.size, 0);
  assert.equal(inbox.nonces.size, 1);
  assert.equal(await app.bridge.reply(reply("1", "1")), "ignored");
  assert.deepEqual(machine.answers, []);
});

test("a resolution arriving before its question suppresses stale notification", async t => {
  const { machine, inbox, sync } = await setup(t);
  machine.resolve();
  await sync();
  machine.ask();
  await sync();
  assert.equal(inbox.messages.size, 0);
});

test("only a direct owner reply to the original DM reaches T3", async t => {
  const { app, machine, sync } = await setup(t);
  machine.ask();
  await sync();
  const calls = machine.calls.length;
  for (const patch of [
    { author: { id: "guest" } }, { guild_id: "server" }, { channel_id: "other" },
    { author: { ...reply("1", "").author, bot: true } }, { webhook_id: "hook" },
    { type: 0 }, { content: "   " }, { message_reference: undefined },
    { message_reference: { message_id: "unknown" } },
    { message_reference: { type: 1, message_id: "1" } },
    { message_reference: { message_id: "1", channel_id: "other" } },
  ]) {
    assert.equal(await app.bridge.reply({ ...reply("1", "2"), ...patch }), "ignored");
  }
  assert.equal(machine.calls.length, calls);
});

test("notifications are generic by default and never read the question", async t => {
  const { app, machine, inbox, sources, sync } = await setup(t);
  sources.set("first", { t3: machine.t3 });
  machine.ask();
  await sync();
  assert.doesNotMatch(inbox.messages.get("1")!.content, /format/);
  assert.equal(await app.bridge.reply(reply("1", "1")), "ignored");
  assert.doesNotMatch(JSON.stringify(machine.calls), /"read"/);
});

test("approvals cannot use the question tool even if sharing is enabled", async t => {
  const { app, machine, inbox, sync } = await setup(t);
  const approval = { ...ticket, kind: "approval" } as const;
  machine.ask(approval);
  await sync();
  assert.match(inbox.messages.get("1")!.content, /permission/);
  assert.equal(await app.bridge.reply(reply("1", "yes")), "ignored");
  machine.resolve(approval);
  await sync();
  assert.match(inbox.messages.get("1")!.content, /Closed/);
  assert.doesNotMatch(JSON.stringify(machine.calls), /t3_pending_request/);
});

test("unsupported forms stay in T3 without copying the prompt", async t => {
  const { app, machine, inbox, sync } = await setup(t);
  const forms = [
    [question, question], [{ ...question, multiSelect: true }],
    [{ ...question, question: "a".repeat(2001) }], [{ ...question, initialAnswer: "private" }],
    [{ ...question, options: [{ label: "x", description: "", value: "y" }] }],
  ];
  for (const [i, form] of forms.entries()) {
    machine.questions = form;
    machine.ask({ ...ticket, requestId: "req-" + i });
    await sync();
    assert.match(inbox.messages.get(String(i + 1))!.content, /Open T3/);
    assert.equal(await app.bridge.reply(reply(String(i + 1), "1")), "ignored");
  }
});

test("a changed prompt invalidates its old reply", async t => {
  const { app, machine, sync } = await setup(t);
  machine.ask();
  await sync();
  machine.questions = [{ ...question, question: "Something else?" }];
  assert.equal(await app.bridge.reply(reply("1", "1")), "changed");
  assert.deepEqual(machine.answers, []);
});

test("missing resolution is caught by checking pending IDs before dispatch", async t => {
  const { app, machine, sync } = await setup(t);
  machine.ask();
  await sync();
  machine.pending.clear();
  assert.equal(await app.bridge.reply(reply("1", "1")), "closed");
  assert.deepEqual(machine.answers, []);
});

test("free text works across restart without storing raw messages", async t => {
  const { app, machine, inbox, sync, restart, file, sources } = await setup(t);
  machine.questions = [{ ...question, question: "@everyone sample-private-prompt", options: [] }];
  machine.ask();
  await sync();
  assert.deepEqual(inbox.messages.get("1")!.allowed_mentions, { parse: [] });
  assert.equal(inbox.messages.get("1")!.flags, 4);
  await restart();
  assert.throws(() => new Bridge(file, { ...owner, userId: "other" }, inbox, sources), /separate ledger/);
  assert.equal(await app.bridge.reply(reply("1", "sample-private-response")), "accepted");
  assert.deepEqual(machine.answers, [{ format: "sample-private-response" }]);
  assert.equal(readFileSync(file).includes("sample-private"), false);
});

test("Discord retry keeps its nonce and failed closing edits are retried", async t => {
  const { app, machine, inbox, sync, restart } = await setup(t);
  machine.ask();
  inbox.loseReceipt = true;
  await assert.rejects(sync(), AggregateError);
  inbox.loseReceipt = false;
  await restart();
  await sync();
  assert.equal(inbox.messages.size, 1);
  inbox.failEdit = true;
  await assert.rejects(app.bridge.reply(reply("1", "2")), /edit/);
  inbox.failEdit = false;
  await sync();
  assert.match(inbox.messages.get("1")!.content, /Closed/);
  assert.equal(machine.answers.length, 1);
});

test("a nonce retry cannot bind a new question to an older DM", async t => {
  const { app, machine, inbox, sync } = await setup(t);
  machine.ask();
  inbox.loseReceipt = true;
  await assert.rejects(sync(), AggregateError);
  inbox.loseReceipt = false;
  machine.questions = [{ ...question, question: "A different question?" }];
  await sync();
  assert.match(inbox.messages.get("1")!.content, /Check this request/);
  assert.equal(await app.bridge.reply(reply("1", "1")), "ignored");
  assert.deepEqual(machine.answers, []);
});

test("a lost T3 acknowledgement never causes a second write", async t => {
  const { app, machine, inbox, sync, restart } = await setup(t);
  machine.ask();
  await sync();
  machine.loseReceipt = true;
  await assert.rejects(app.bridge.reply(reply("1", "1")), /receipt/);
  await restart();
  assert.equal(await app.bridge.reply(reply("1", "1")), "ignored");
  await sync();
  assert.equal(machine.answers.length, 1);
  assert.match(inbox.messages.get("1")!.content, /Closed/);
});

test("a timed-out Discord answer that lands after recovery keeps its confirmation", async t => {
  const { app, machine, inbox, sources, sync, restart } = await setup(t);
  machine.ask();
  await sync();
  let complete!: () => Promise<unknown>;
  let attempts = 0;
  sources.get("first")!.t3 = new T3(async (method, params) => {
    if (JSON.stringify(params).includes('"respond"')) {
      attempts++;
      complete = () => machine.call(method, params);
      throw new Error("timeout");
    }
    return machine.call(method, params);
  });
  await assert.rejects(app.bridge.reply(reply("1", "1")), /timeout/);
  await restart();
  await sync();
  assert.match(inbox.messages.get("1")!.content, /Check this request/);
  assert.equal(await app.bridge.reply(reply("1", "2")), "ignored");
  assert.deepEqual(machine.answers, []);
  await restart();
  await complete();
  await sync();
  assert.equal(attempts, 1);
  assert.deepEqual(machine.answers, [{ format: "CSV" }]);
  assert.match(inbox.messages.get("1")?.content ?? "", /Closed in T3/);
});

test("a history gap survives delivery failure and restart until the next successful sync", async t => {
  const { app, machine, inbox, sync, restart } = await setup(t);
  machine.ask();
  machine.truncated = true;
  inbox.loseReceipt = true;
  await assert.rejects(sync(), AggregateError);
  machine.truncated = false;
  inbox.loseReceipt = false;
  await restart();
  assert.equal((await app.bridge.sync("second")).truncated, false);
  assert.equal((await sync()).truncated, true);
  assert.equal((await sync()).truncated, false);
  assert.equal(inbox.messages.size, 1);
});

test("malformed pages fail before checkpointing, and history gaps are surfaced", async t => {
  const { sources, machine, sync, inbox } = await setup(t);
  machine.ask();
  sources.get("first")!.t3 = new T3(async () => ({
    events: [{ data: { type: "thread.needs_input" } }], cursor: "99", hasMore: false, truncated: false,
  }));
  await assert.rejects(sync(), /Invalid T3 input event/);
  sources.get("first")!.t3 = machine.t3;
  machine.truncated = true;
  assert.deepEqual(await sync(), { more: false, truncated: true });
  assert.equal(inbox.messages.size, 1);
});

const dmTarget = { guildId: "guild", botId: "bot", ownerId: owner.userId, dmChannelId: owner.dmChannelId };
function control(inbox: Inbox, id: string, index = 0) {
  return inbox.messages.get(id)!.components![0]!.components[index] as {
    custom_id: string; type: number; label?: string; options?: { label: string; value: string }[];
  };
}

async function click(bridge: Bridge, id: string, customId: string, patch: object = {}) {
  let ack = "";
  await onControl({
    customId, guildId: null, channelId: owner.dmChannelId, applicationId: dmTarget.botId,
    message: { id, author: { id: dmTarget.botId } }, user: { id: owner.userId },
    isButton: () => true, isStringSelectMenu: () => false, isModalSubmit: () => false,
    deferReply: async () => {}, editReply: async (text: string) => { ack = text; }, ...patch,
  } as unknown as Interaction, dmTarget, bridge, { discuss: async () => assert.fail() }, async () => assert.fail());
  return ack;
}

test("forwarded DM buttons bind the owner, channel, bot, machine and request across restart", async t => {
  const { app, machine, other, inbox, sync, restart, sources } = await setup(t);
  sources.get("first")!.environmentId = "desktop";
  machine.ask();
  other.ask();
  await sync();
  await app.bridge.sync("second");
  const dm = inbox.messages.get("1")!;
  assert.match(dm.content, /Choose below.*Reply/);
  assert.deepEqual(dm.components![1]!.components, [
    { type: 2, style: 5, label: "Open in T3", url: "https://app.t3.codes/threads/desktop/thread-1" },
  ]);
  const button = control(inbox, "1", 1);
  assert.equal(button.type, 2);
  assert.equal(button.label, "JSON");
  await restart();
  for (const patch of [{ guildId: "guild" }, { channelId: "other" }, { applicationId: "other" },
    { user: { id: "guest" } }, { user: { id: owner.userId, bot: true } },
    { message: { id: "1", author: { id: "other" } } },
    { message: { id: "1", author: { id: "bot" }, webhookId: "webhook" } }]) {
    await click(app.bridge, "1", button.custom_id, patch);
  }
  await click(app.bridge, "2", button.custom_id);
  await click(app.bridge, "1", button.custom_id.replace("pick-1", "discuss"));
  assert.deepEqual(machine.answers, []);
  assert.deepEqual(other.answers, []);
  await Promise.all([click(app.bridge, "1", button.custom_id), click(app.bridge, "1", button.custom_id)]);
  assert.deepEqual(machine.answers, [{ format: "JSON" }]);
  assert.deepEqual(inbox.messages.get("1")!.components, []);
  assert.equal(await app.bridge.reply(reply("1", "2")), "ignored");
  assert.equal(await app.bridge.reply(reply("2", "1")), "accepted");
  assert.deepEqual(other.answers, [{ format: "CSV" }]);
});

test("forwarded dropdowns select exact labels and reject invalid, changed or expired questions", async t => {
  const { app, machine, sync, inbox } = await setup(t);
  const options = Array.from({ length: 6 }, (_, i) => ({ label: "Option " + i, description: "Details" }));
  machine.questions = [{ ...question, options, allowCustomAnswer: true }];
  for (const requestId of ["a", "b", "c", "d"]) machine.ask({ ...ticket, requestId });
  await sync();
  const menu = control(inbox, "1");
  assert.equal(menu.type, 3);
  assert.deepEqual(menu.options![5], { label: "Option 5", value: "5" });
  const choose = (id: string, ...values: string[]) => click(app.bridge, id, control(inbox, id).custom_id,
    { isButton: () => false, isStringSelectMenu: () => true, values });
  await choose("1", "6");
  await choose("1", "1", "2");
  await click(app.bridge, "1", menu.custom_id.replace("select", "pick-1"));
  assert.equal(machine.answers.length, 0);
  assert.match(await choose("1", "5"), /sent to T3/);
  assert.equal(await app.bridge.reply(reply("2", "some other answer")), "accepted");
  machine.pending.delete("c");
  assert.match(await choose("3", "1"), /resolved/);
  machine.questions = [{ ...question, options: options.reverse(), allowCustomAnswer: true }];
  assert.match(await choose("4", "2"), /changed/);
  assert.deepEqual(machine.answers, [{ format: "Option 5" }, { format: "some other answer" }]);
  for (const body of inbox.messages.values()) assert.deepEqual(body.components, []);
});

test("DM controls preserve the numbered fallback and never attach to unsupported requests", async t => {
  const { app, machine, sync, inbox } = await setup(t);
  machine.questions = [{ ...question, options: [{ label: "x".repeat(81), description: "" }] }];
  machine.ask();
  await sync();
  assert.equal(control(inbox, "1").type, 3);
  machine.questions = [{ ...question, options: Array.from({ length: 26 }, (_, i) => ({ label: String(i), description: "" })) }];
  machine.ask({ ...ticket, requestId: "many" });
  await sync();
  assert.equal(inbox.messages.get("2")!.components, undefined);
  assert.equal(await app.bridge.reply(reply("2", "26")), "accepted");
  machine.ask({ ...ticket, kind: "approval", requestId: "permission" });
  await sync();
  assert.equal(inbox.messages.get("3")!.components, undefined);
  assert.deepEqual(machine.answers, [{ format: "25" }]);
});

test("a lost DM receipt cannot rebind controls when only the underlying question ID changes", async t => {
  const { app, machine, sync, inbox, restart } = await setup(t);
  machine.ask();
  inbox.loseReceipt = true;
  await assert.rejects(sync());
  const id = control(inbox, "1").custom_id;
  await restart();
  inbox.loseReceipt = false;
  machine.questions = [{ ...question, id: "other" }];
  await sync();
  assert.deepEqual(inbox.messages.get("1")!.components, []);
  assert.match(await click(app.bridge, "1", id), /no longer active/);
  assert.deepEqual(machine.answers, []);
});
