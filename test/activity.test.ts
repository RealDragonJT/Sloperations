import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { active, activityProbe, noteDM } from "../src/activity.js";
import { deliver, enqueue, openStore, policy } from "../src/continuity.js";
import type { Discord } from "../src/discord.js";
import { localMcp } from "../src/host.js";
import { activityPage, T3 } from "../src/t3.js";

const profile = { userId: "owner", dmChannelId: "dm", project: "private", bot: "bot" };
const open = (path = ":memory:") => openStore(path, profile.project, profile,
  policy({ COORDINATOR_QUIET_HOURS: "7-14", COORDINATOR_SOCIAL: "true" }));
const start = Date.UTC(2026, 5, 4, 9);
const snowflake = (at: number) => String(BigInt(at - 1420070400000) << 22n);
const dm = { id: snowflake(start), type: 0, author: { id: "owner", bot: false }, channel_id: "dm", content: "Hi" };
const time = new Date(start).toISOString();
const item = { type: "user_message", createdBy: "user", creationSource: "web", updatedAt: time, runId: "run" };
const page = { thread: { threadId: "chat", projectId: "private" }, items: [item],
  recentRuns: [{ runId: "run", requestedAt: time }] };
function receiver(sent: string[]): Discord {
  return { async send(channel, payload) {
    assert.equal(channel, "dm");
    sent.push(payload.content);
    return { id: String(sent.length), content: payload.content };
  }, async edit() { assert.fail(); } };
}

test("owner chat releases a private maintenance report once, survives restart and expires", async () => {
  const dir = mkdtempSync(join(tmpdir(), "chat-"));
  const file = join(dir, "private.sqlite");
  let db = open(file);
  try {
    let now = start;
    const sent: string[] = [];
    const drain = () => deliver(db, receiver(sent), () => now);
    enqueue(db, "maintenance:one", "task", "Please review", now);
    await drain();
    assert.deepEqual(sent, []);
    noteDM(db, profile, dm, now);
    db.close();
    db = open(file);
    await drain();
    assert.equal(enqueue(db, "maintenance:one", "task", "Retry", now).duplicate, true);
    assert.equal(enqueue(db, "social", "social", "chat", now).status, "suppressed");
    now += 599999;
    enqueue(db, "two", "task", "Result", now);
    await drain();
    now++;
    noteDM(db, profile, dm, now);
    enqueue(db, "three", "task", "Later", now);
    enqueue(db, "alarm", "reminder", "Due", now);
    await drain();
    assert.deepEqual(sent, ["Please review", "Result", "Due"]);
    noteDM(db, profile, { ...dm, id: snowflake(now), type: 19, message_reference: { channel_id: "dm" } }, now);
    await drain();
    assert.deepEqual(sent, ["Please review", "Result", "Due", "Later"]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("untrusted, forwarded, stale and future messages cannot release a task", t => {
  const db = open();
  t.after(() => db.close());
  for (const change of [
    { author: { id: "other", bot: false } }, { author: { ...dm.author, bot: true } },
    { guild_id: "server" }, { channel_id: "elsewhere" }, { webhook_id: "webhook" }, { content: "" },
    { id: snowflake(start - 600001) }, { id: snowflake(start + 1) }, { id: "malformed" },
    { type: 19, message_reference: { channel_id: "dm", type: 1 } }, { message_reference: { type: 1 } },
  ]) noteDM(db, profile, { ...dm, ...change }, start);
  assert.equal(active(db, start, true), false);
  noteDM(db, profile, dm, start);
  noteDM(db, profile, { ...dm, id: snowflake(start - 1000) }, start);
  assert.equal(active(db, start + 599999, false), true);
  assert.equal(active(db, start - 1, false), false);
});

test("only native local owner input with matching origin and original timestamps counts", async () => {
  const inspect = (edit: object, response = {}) => new T3(async () => ({
    ...page, items: [{ ...item, ...edit }], ...response,
  })).ownerActivity("chat", profile.project, start);
  for (const edit of [{ createdBy: "agent" }, { creationSource: "mcp" }, { creationSource: "server" },
    { type: "assistant_message" }, { senderThreadId: "sender" }, { sourceThreadId: "source" },
    { runId: "other" }, { visibility: "inherited" }, { visibility: "synthetic" },
    { updatedAt: new Date(start + 1000).toISOString() }, { updatedAt: "" }]) {
    assert.equal(await inspect(edit), undefined);
  }
  for (const patch of [{ threadId: "elsewhere" }, { projectId: "elsewhere" }, { movedTo: {} }, { archived: true }]) {
    await assert.rejects(inspect({}, { thread: { ...page.thread, ...patch } }));
  }
  assert.equal(await inspect({ creationSource: "mobile", visibility: "local" }), start);
  assert.equal(await inspect({ sourceThreadId: "chat", visibility: "local" }), start);
  assert.equal(await inspect({ sourceThreadId: "chat", senderThreadId: "other", visibility: "local" }), undefined);
  assert.equal(await inspect({}, { recentRuns: [{ runId: "run", requestedAt: new Date(start - 700000).toISOString() }] }),
    start - 700000);
  await assert.rejects(new T3(async () => page, "remote").ownerActivity("chat", profile.project, start));
});

test("poll T3 only for a held task, fail closed, and recheck the window mid-batch", async t => {
  const db = open();
  t.after(() => db.close());
  let now = start, calls = 0;
  const api = new T3(async () => {
    if (++calls === 1) throw new Error("offline");
    return page;
  });
  const probe = activityProbe(db, api, () => "chat", "private", () => now);
  const sent: string[] = [];
  const discord = receiver(sent);
  const drain = () => deliver(db, discord, () => now, probe);
  await drain();
  assert.equal(calls, 0);
  enqueue(db, "one", "task", "one", now);
  await assert.rejects(drain(), /offline/);
  await drain();
  assert.equal(calls, 1);
  assert.deepEqual(sent, []);
  now += 15000;
  await drain();
  assert.equal(calls, 2);
  assert.equal(active(db, now, false), false);
  assert.equal(active(db, now, true), true);
  enqueue(db, "two", "task", "two", now);
  await deliver(db, { ...discord, async send(ch, payload) {
    now = start + 600000;
    return discord.send(ch, payload);
  } }, () => now, probe);
  assert.deepEqual(sent, ["one"]);
  await drain();
  assert.deepEqual(sent, ["one"]);
  now = start + 5 * 3600000;
  await drain();
  assert.deepEqual(sent, ["one", "two"]);
});

test("the local transport pins chat activity to the coordinator thread with minimal text", async () => {
  const call = localMcp(1234, async () => "read", async (_, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer read");
    assert.deepEqual(JSON.parse(String(init?.body)).params.arguments, { threadId: "chat", ...activityPage });
    return Response.json({ id: 1, result: { structuredContent: page } });
  }, "answer", () => "chat");
  for (const patch of [{ threadId: "other" }, { environmentId: "remote" }, { maxCharsPerItem: 10 },
    { view: "activity" }, { itemId: "id" }]) {
    await assert.rejects(call("tools/call", { name: "t3_thread_read",
      arguments: { threadId: "chat", ...activityPage, ...patch } }));
  }
  assert.equal(await new T3(call).ownerActivity("chat", profile.project, start), start);
});
