import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { deliver, enqueue, openStore, policy } from "../src/continuity.js";
import { Coordinator } from "../src/coordinator.js";
import { reconcile } from "../src/handoffs.js";
import type { Discord } from "../src/discord.js";

const profile = { project: "test", bot: "bot", userId: "owner", dmChannelId: "private" };
const config = policy({ COORDINATOR_QUIET_HOURS: "23-7", COORDINATOR_SOCIAL: "true" });
const open = (path = ":memory:") => openStore(path, profile.project, profile, config);
const utc = (hour: number) => Date.UTC(2026, 0, 1, hour);
function temp(t: TestContext, close?: () => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "continuity-"));
  t.after(async () => {
    await close?.();
    rmSync(dir, { recursive: true, force: true });
  });
  return join(dir, "conversation.sqlite");
}

test("real stdio tools persist corrections, journal, assignments and wake receipts across sessions", async t => {
  const clients: Client[] = [];
  const path = temp(t, async () => {
    await Promise.all(clients.map(client => client.close()));
    bridge.close();
  });
  const bridge = open(path);
  const connect = async () => {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["dist/src/companion-stdio.js", path, "test"] }));
    clients.push(client);
    return async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args });
      assert.ok(!response.isError);
      return JSON.parse((response.content as {text: string}[])[0]!.text);
    };
  };
  const call = await connect();
  const memory = { kind: "fact", key: "bike", text: "red bike", source: "owner" };
  await call("memory_remember", memory);
  await call("memory_remember", { ...memory, text: "blue bike" });
  await call("memory_remember", { ...memory, key: "day-1", kind: "journal", text: "Ride delayed" });
  const task = { id: "task:1", target: "worker", summary: "Check build", state: "active" };
  await call("task_record", task);
  const wake = { id: "wake:1", content: "Check the oven", kind: "reminder" };
  assert.equal((await call("notify_owner", wake)).status, "queued");
  const again = await connect();
  assert.equal((await again("memory_search", { query: "BIKE blue" }))[0].text, "blue bike");
  assert.deepEqual(await again("memory_search", { query: "red" }), []);
  assert.equal((await again("memory_search", { kind: "journal" })).length, 1);
  await again("memory_forget", { key: "bike" });
  assert.deepEqual(await call("memory_search", { query: "bike" }), []);
  assert.equal((await again("tracked_tasks", {}))[0].id, task.id);
  assert.equal((await again("task_record", { ...task, target: "other" })).saved, false);
  await again("task_record", { ...task, state: "completed" });
  assert.deepEqual(await call("tracked_tasks", {}), []);
  assert.equal((await call("tracked_tasks", { id: task.id }))[0].state, "completed");
  assert.equal((await again("notify_owner", wake)).duplicate, true);
  assert.equal((await again("delivery_status", { id: wake.id })).sent, null);
  await deliver(bridge, { async send(channel, payload) {
    assert.equal(channel, "private");
    assert.equal(payload.content, wake.content);
    return { id: "receipt", content: payload.content };
  }, async edit() { assert.fail(); } });
  assert.ok((await again("delivery_status", { id: wake.id })).sent);
  assert.equal((await call("notify_owner", wake)).status, "delivered");
  assert.equal(bridge.prepare("SELECT content FROM notifications").get()?.content, null);
  const handoff = { ...task, id: "run:thread:worker:ordinal:9", target: "[Build](t3-thread://v2/workstation/worker)" };
  assert.deepEqual(await call("task_record", handoff), { saved: true, tracked: true });
  const [stored] = await again("tracked_tasks", {});
  assert.equal(stored.runId, handoff.id);
  assert.equal(stored.environmentId, "workstation");
  await reconcile(bridge, new Map([["workstation", {
    async runOutcome() { return { status: "completed" as const, ended: Date.now() - 100000 }; },
  }]]));
  assert.deepEqual(await again("tracked_tasks", {}), []);
  const [closed] = await again("tracked_tasks", { id: handoff.id });
  assert.equal(closed.outcome, "completed");
  assert.equal((await call("notify_owner", { id: handoff.id, kind: "task", content: "Done" })).duplicate, true);
  assert.equal((await again("delivery_status", { id: handoff.id })).status, "queued");
  const rollout = { ...handoff, id: "rollout", runId: "run:thread:worker:ordinal:10", deferRecovery: true };
  assert.equal((await call("task_record", rollout)).tracked, true);
  const runId = "run:thread:worker:ordinal:12";
  assert.equal((await again("task_record", { ...rollout, previousRunId: rollout.runId, runId })).saved, true);
  const [tracked] = await call("tracked_tasks", { id: rollout.id });
  assert.equal(tracked.deferRecovery, 1);
  assert.equal(tracked.runId, runId);
  const report = { id: rollout.id, kind: "task", content: "Verified release" };
  assert.equal((await call("notify_owner", report)).status, "suppressed");
  const final = { runId, outcome: "completed" };
  assert.equal((await again("notify_owner", { ...report, final })).status, "queued");
  assert.equal((await call("notify_owner", { ...report, final })).duplicate, true);
  assert.deepEqual(await again("tracked_tasks", {}), []);
});

test("unknown profiles, existing conversation mismatch and cross-project access fail closed", t => {
  const path = temp(t);
  assert.throws(() => openStore(path, "test"));
  open(path).close();
  assert.throws(() => openStore(path, "other"), /Wrong project/);
  for (const field of ["userId", "bot", "dmChannelId"]) {
    assert.throws(() => openStore(path, "test", { ...profile, [field]: "changed" }, config));
  }
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE conversation(owner,channel,project); INSERT INTO conversation VALUES('foreign','private','test')");
  old.close();
  assert.throws(() => open(path), /Conversation mismatch/);
});

test("an owner DM waits for a concurrent tool write and is processed once", async t => {
  const file = temp(t);
  open(file).close();
  const replies: string[] = [];
  const coordinator = new Coordinator(file, {
    ...profile, provider: "local", model: "test", eventsReady: () => true,
  }, async () => JSON.stringify({ threadId: "chat", status: "completed", reply: "hello" }));
  // Release the lock from a separate event loop while DatabaseSync waits.
  const writer = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const db = new (require("node:sqlite").DatabaseSync)(workerData);
    // Match the live companion's lock handling on both sides of the race.
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    parentPort.postMessage("locked");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 150);
  `, { eval: true, workerData: file });
  try {
    await once(writer, "message");
    const message = { author: { id: "owner", bot: false }, type: 0, id: "123",
      channel_id: "private", content: "Hi" };
    const send = async (text: string) => { replies.push(text); };
    await coordinator.receive(message, send);
    await coordinator.receive(message, send);
    assert.deepEqual(replies, ["hello"]);
  } finally {
    await writer.terminate();
    await coordinator.close();
  }
});

test("delayed social deliveries move both the four-hour and rolling daily boundaries", async t => {
  const db = open();
  t.after(() => db.close());
  const delay = 14 * 60000;
  const discord: Discord = { async send(_, payload) {
    return { id: "ok", content: payload.content };
  }, async edit() { assert.fail(); } };
  const social = (id: string, at: number) => enqueue(db, id, "social", "chat", at).status;
  assert.equal(social("first", utc(8)), "queued");
  assert.equal(social("pending", utc(8) + 1), "suppressed");
  await deliver(db, discord, () => utc(8) + delay);
  assert.equal(social("early", utc(12)), "suppressed");
  assert.equal(social("second", utc(12) + delay), "queued");
  await deliver(db, discord, () => utc(12) + delay);
  assert.equal(social("tomorrow", utc(32)), "suppressed");
  assert.equal(social("third", utc(32) + delay), "queued");
});

test("spacing starts on receipt and a slow send cannot push the next message into quiet hours", async t => {
  const db = open();
  t.after(() => db.close());
  let now = utc(23) - 5000;
  const sent: string[] = [];
  const discord: Discord = { async send(_, payload) {
    sent.push(payload.content);
    now += 10000;
    return { id: "ok", content: payload.content };
  }, async edit() { assert.fail(); } };
  enqueue(db, "task", "task", "task", now);
  enqueue(db, "chat", "social", "late", now);
  await deliver(db, discord, () => now);
  assert.deepEqual(sent, ["task"]);
  now = utc(32);
  enqueue(db, "first", "social", "new", now);
  await deliver(db, discord, () => now);
  assert.deepEqual(sent, ["task", "new"]);
  assert.equal(enqueue(db, "next", "social", "early", utc(36)).status, "suppressed");
  assert.equal(enqueue(db, "next", "social", "on time", utc(36) + 10000).status, "queued");
});

test("the drain suppresses an old pending social message that violates actual delivery spacing", async t => {
  const db = open();
  t.after(() => db.close());
  // Simulate a queue inherited from an earlier bridge version.
  db.exec(`INSERT INTO notifications(id,kind,content,created,sent,receipt)
    VALUES ('old','social',NULL,${utc(8)},${utc(8) + 840000},'receipt'),
           ('legacy','social','hello',${utc(12)},NULL,NULL)`);
  await deliver(db, { async send() { assert.fail(); }, async edit() { assert.fail(); } }, () => utc(12));
  assert.equal(enqueue(db, "legacy", "social", "hello", utc(17)).status, "suppressed");
  assert.equal(enqueue(db, "valid", "social", "hello", utc(17)).status, "queued");
});

test("a lost receipt retries with the same nonce on restart and does not block other messages", async t => {
  const path = temp(t);
  let db = open(path);
  const calls: string[] = [];
  const discord: Discord = {
    async send(channel, payload) {
      assert.equal(channel, profile.dmChannelId);
      assert.deepEqual(payload.allowed_mentions.parse, []);
      assert.ok(payload.enforce_nonce);
      calls.push(payload.nonce);
      if (calls.length === 1) throw new Error("disconnected");
      return { id: "ok", content: payload.content };
    }, async edit() { assert.fail(); },
  };
  enqueue(db, "first", "reminder", "@everyone", utc(1));
  enqueue(db, "second", "reminder", "hello", utc(1));
  await assert.rejects(deliver(db, discord, () => utc(1)));
  db.close();
  db = open(path);
  await deliver(db, discord, () => utc(1) + 1000);
  assert.equal(calls.length, 2);
  await deliver(db, discord, () => utc(1) + 5001);
  await deliver(db, discord, () => utc(1) + 6000);
  assert.equal(calls.length, 3);
  assert.equal(calls[0], calls[2]);
  assert.notEqual(calls[0], calls[1]);
  db.close();
});

test("quiet hours defer task reports, allow requested reminders and suppress social chatter", async () => {
  const db = open();
  const sent: string[] = [];
  const discord: Discord = { async send(_, payload) {
    sent.push(payload.content); return { id: "ok", content: payload.content };
  }, async edit() { assert.fail(); } };
  const social = (n: number) => enqueue(db, String(n), "social", "chat", utc(n)).status;
  assert.equal(social(0), "suppressed");
  enqueue(db, "a", "task", "report", utc(1));
  enqueue(db, "b", "reminder", "remind", utc(1));
  await deliver(db, discord, () => utc(1));
  assert.deepEqual(sent, ["remind"]);
  assert.equal(social(7), "queued");
  await deliver(db, discord, () => utc(7));
  assert.deepEqual(sent, ["remind", "report", "chat"]);
  assert.equal(social(8), "suppressed");
  assert.equal(social(12), "queued");
  await deliver(db, discord, () => utc(17));
  assert.equal(sent.length, 3);
  assert.equal(social(12), "suppressed");
  assert.equal(social(17), "queued"); // Expired messages never reached the owner.
  assert.equal(social(23), "suppressed");
  db.close();
  assert.throws(() => policy({ COORDINATOR_QUIET_HOURS: "28-9" }));
  const off = openStore(":memory:", "test", profile, policy({}));
  assert.equal(enqueue(off, "hi", "social", "hello").status, "suppressed");
  off.close();
});

test("daytime quiet hours follow local daylight saving changes", async () => {
  const db = openStore(":memory:", "test", profile, policy({
    COORDINATOR_TIMEZONE: "America/Chicago", COORDINATOR_QUIET_HOURS: "7-14", COORDINATOR_SOCIAL: "true",
  }));
  for (const [month, start] of [[0, 13], [6, 12]] as const) {
    const time = (hour: number) => Date.UTC(2026, month, 1, hour);
    const check = (h: number) => enqueue(db, String(time(h)), "social", "hi", time(h)).status;
    assert.equal(check(start - 1), "queued");
    assert.equal(check(start), "suppressed");
    assert.equal(check(start + 6), "suppressed");
    assert.equal(check(start + 7), "queued");
  }
  db.close();
});

test("a compact DM carries only its origin and new content", async () => {
  const coordinator = new Coordinator(":memory:", {
    ...profile, compact: true, provider: "local", model: "test", eventsReady: () => true,
  }, async (_, input) => {
    assert.equal(input, "[Owner DM · auto-reply]\nHi");
    return JSON.stringify({ threadId: "chat", status: "completed", reply: "hello" });
  });
  await coordinator.receive({ author: { id: "owner", bot: false }, type: 0, id: "123",
    channel_id: "private", content: "Hi" }, async text => assert.equal(text, "hello"));
  await coordinator.close();
});

test("direct replies deduplicate retries, expire old buttons and allow fallback after a failed send", async t => {
  const { direct, answered } = await import("../src/continuity.js");
  const { select } = await import("../src/choices.js");
  const db = openStore(":memory:", "test", { userId: "owner", dmChannelId: "private", bot: "bot", project: "test" }, policy({}));
  t.after(() => db.close());
  db.exec("INSERT INTO dm_inputs VALUES ('one')");
  const id = direct(db, "one", "test", "Pick", { mode: "buttons", options: ["A","B","C","D","E","F"] });
  let now = Date.now(), nonce = "", fail = true, sent = 0;
  const drain = () => deliver(db, {
    async send(_, payload) {
      if (nonce) assert.equal(nonce, payload.nonce);
      nonce = payload.nonce;
      if (fail) throw new Error("offline");
      sent++;
      const rows = (payload as { components?: { components: unknown[] }[] }).components!;
      assert.deepEqual(rows.map(r => r.components.length), [5,1]);
      return { id: "receipt", content: "Pick" };
    }, async edit() { assert.fail(); },
  }, () => now);
  await assert.rejects(drain());
  assert.equal(direct(db, "one", "test", "Pick"), id);
  now += 6000;
  fail = false;
  await drain();
  assert.equal(sent, 1);
  assert.equal(await answered(db, "one"), true);
  const token = db.prepare("SELECT token FROM chat_choices").get()!.token;
  db.exec("UPDATE chat_choices SET created=0");
  assert.equal(select(db, { id: "interaction", user: { id: "owner", username: "Owner", bot: false },
    customId: "chat:" + token + ":0", guildId: null, channelId: "private",
    message: { id: "receipt", author: { id: "bot" } } }), undefined);
  direct(db, "one", "next", "Next");
  nonce = "";
  fail = true;
  await assert.rejects(drain());
  now += 6000;
  await assert.rejects(drain());
  assert.equal(await answered(db, "one"), false);
  fail = false;
  await drain();
  assert.equal(sent, 1);
});
