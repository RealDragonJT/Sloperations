import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { deliver, enqueue, openStore, policy } from "../src/continuity.js";
import { recordTask, reconcile } from "../src/handoffs.js";
import { T3 } from "../src/t3.js";
import { localMcp } from "../src/host.js";
import type { Discord } from "../src/discord.js";

const profile = { userId: "owner", dmChannelId: "private", project: "test", bot: "bot" };
const open = (path = ":memory:") => openStore(path, profile.project, profile, policy({ COORDINATOR_QUIET_HOURS: "23-7" }));
const at = Date.UTC(2026, 5, 1, 1);
const clock = () => at;
const run = "run:thread:mcp%3Aworker:ordinal:42";
const target = "[Private title](t3-thread://v2/remote/mcp:worker)";
const task = { id: run, target, state: "active", summary: "Private notes @everyone" };
const terminal = { runId: run, status: "completed", completedAt: new Date(at - 90000).toISOString() };
const thread = { threadId: "mcp:worker", pendingRequestCount: 0, title: "Private", latestRunId: "newer" };
const metadata = { items: [], thread, recentRuns: [{ ...terminal, runId: "newer", status: "failed" }, terminal] };
const source = (value: unknown = metadata) => new Map([["remote", new T3(async () => value, "remote")]]);
const discord = (sent: string[]): Discord => ({
  async send(channel, payload) {
    assert.equal(channel, "private");
    assert.deepEqual(payload.allowed_mentions.parse, []);
    sent.push(payload.content);
    return { id: "ok", content: payload.content };
  }, async edit() { assert.fail(); },
});

test("upgrading an existing assignment store does not replay old work", () => {
  const dir = mkdtempSync(join(tmpdir(), "upgrade-"));
  const path = join(dir, "state.sqlite");
  let db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE assignments(id TEXT PRIMARY KEY,target TEXT,summary TEXT,state TEXT,updated INTEGER)");
    db.prepare("INSERT INTO assignments VALUES(?,?,?,?,?)").run(run, target, "existing", "active", at);
    db.close();
    db = open(path);
    assert.equal(db.prepare("SELECT summary FROM assignments").get()?.summary, "existing");
    assert.equal(db.prepare("SELECT * FROM handoffs").get(), undefined);
    assert.equal(recordTask(db, task).tracked, true);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recovery after restart follows the exact run through quiet hours and a late callback", async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-"));
  const path = join(dir, "state.sqlite");
  let db = open(path);
  try {
    assert.deepEqual(recordTask(db, task), { saved: true, tracked: true });
    db.close();
    db = open(path);
    const sent: string[] = [];
    await reconcile(db, source(), clock);
    assert.equal(db.prepare("SELECT state FROM assignments").get()?.state, "completed");
    await deliver(db, discord(sent), clock);
    assert.deepEqual(sent, []);
    db.close();
    db = open(path);
    await reconcile(db, source(), clock);
    assert.equal(recordTask(db, task).saved, false);
    assert.equal(enqueue(db, run, "task", "late callback", at).duplicate, true);
    const morning = () => at + 6 * 3600000;
    await deliver(db, discord(sent), morning);
    assert.equal(enqueue(db, run, "task", "very late callback", morning()).status, "delivered");
    await deliver(db, discord(sent), morning);
    assert.deepEqual(sent, ["A tracked T3 run completed.\nhttps://app.t3.codes/threads/remote/mcp%3Aworker"]);
    assert.equal(db.prepare("SELECT content FROM notifications").get()?.content, null);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a callback winning the race retains its own report, and a silent task stays silent", async t => {
  const db = open();
  t.after(() => db.close());
  recordTask(db, task);
  const notifyFirst = new T3(async () => {
    recordTask(db, { ...task, state: "completed" });
    enqueue(db, run, "task", "Verified report", at);
    return metadata;
  });
  await reconcile(db, new Map([["remote", notifyFirst]]), clock);
  assert.equal(db.prepare("SELECT content FROM notifications").get()?.content, "Verified report");
  const silent = { ...task, target: "t3-thread://v2/local/mcp:worker", id: "task:b", runId: run, notify: false };
  assert.equal(recordTask(db, silent).tracked, true);
  assert.equal(enqueue(db, silent.id, "task", "leak", at).status, "suppressed");
  assert.equal(recordTask(db, { ...silent, notify: true }).saved, false);
  await reconcile(db, new Map([["local", new T3(async () => metadata)]]), clock);
  assert.equal(db.prepare("SELECT outcome FROM handoffs WHERE id='task:b'").get()?.outcome, "completed");
  assert.equal(db.prepare("SELECT count(*) AS n FROM notifications").get()?.n, 1);
});

test("unknown, newer, running, moved, pending and too-recent results never close the handoff", async t => {
  const db = open();
  t.after(() => db.close());
  recordTask(db, task);
  await reconcile(db, new Map(), clock);
  for (const recentRuns of [
    [], [metadata.recentRuns[0]], [terminal, terminal], [{ ...terminal, status: "waiting" }],
    [{ ...terminal, status: "invented" }], [{ ...terminal, completedAt: null }],
    [{ ...terminal, completedAt: new Date(at - 89999).toISOString() }],
  ]) await reconcile(db, source({ ...metadata, recentRuns }), clock);
  for (const fields of [{ activeRunId: run }, { movedTo: {} }, { pendingRequestCount: 1 },
    { blockedOnThreadWait: true }, { pendingBackgroundTasks: [{ kind: "subagent" }] }]) {
    await reconcile(db, source({ ...metadata, thread: { ...thread, ...fields } }), clock);
  }
  for (const invalid of [{}, { ...metadata, items: [{ text: "private" }] },
    { ...metadata, thread: { ...thread, link: "[Other](t3-thread://v2/elsewhere/mcp:worker)" } },
    { ...metadata, thread: { ...thread, threadId: "wrong" } }]) {
    await assert.rejects(reconcile(db, source(invalid), clock), /checks pending/);
  }
  assert.equal(db.prepare("SELECT state FROM assignments").get()?.state, "active");
  assert.equal(db.prepare("SELECT * FROM notifications").get(), undefined);
  await reconcile(db, source(), clock);
  assert.equal(db.prepare("SELECT outcome FROM handoffs").get()?.outcome, "completed");
});

test("notification persistence and settlement are atomic even across a retry", async t => {
  const db = open();
  t.after(() => db.close());
  recordTask(db, task);
  db.exec(`CREATE TRIGGER fail BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT, 'busy'); END`);
  await assert.rejects(reconcile(db, source(), clock));
  assert.equal(db.prepare("SELECT outcome FROM handoffs").get()?.outcome, null);
  assert.equal(db.prepare("SELECT state FROM assignments").get()?.state, "active");
  db.exec("DROP TRIGGER fail");
  await Promise.all([reconcile(db, source(), clock), reconcile(db, source(), clock)]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM notifications").get()?.n, 1);
});

test("only exact bindings are enrolled and assignments cannot be redirected or duplicated", t => {
  const db = open();
  t.after(() => db.close());
  for (const bad of ["remote", "t3-thread://v2/remote/unrelated", "t3-thread://v2/remote/..", target + " text"]) {
    assert.equal(recordTask(db, { ...task, target: bad, runId: run }).saved, false);
  }
  assert.equal(recordTask(db, { ...task, id: "ordinary" }).tracked, false);
  assert.equal(recordTask(db, task).tracked, true);
  assert.equal(recordTask(db, { ...task, id: "duplicate", runId: run }).saved, false);
  assert.equal(recordTask(db, { ...task, target: "elsewhere" }).saved, false);
  assert.equal(recordTask(db, { ...task, runId: run + "1" }).saved, false);
  assert.equal(enqueue(db, run, "reminder", "bypass", at).status, "suppressed");
  assert.equal(db.prepare("SELECT count(*) AS n FROM handoffs").get()?.n, 1);
});

test("bounded scans rotate past unavailable hosts and preserve each terminal outcome", async t => {
  const db = open();
  t.after(() => db.close());
  for (let i = 0; i < 8; i++) {
    recordTask(db, { ...task, id: "id" + i, target: "t3-thread://v2/offline/mcp:worker", runId: run + i });
  }
  const statuses = ["interrupted", "rolled_back", "failed", "cancelled"];
  const runs = statuses.map((status, i) => ({ ...terminal, runId: run + i, status }));
  for (const r of runs) recordTask(db, { ...task, id: r.runId });
  const sources = source({ ...metadata, recentRuns: runs });
  sources.set("offline", new T3(async () => { throw new Error("outage"); }));
  await assert.rejects(reconcile(db, sources, clock));
  assert.equal(db.prepare("SELECT * FROM notifications").get(), undefined);
  await assert.rejects(reconcile(db, sources, () => at + 30000));
  assert.deepEqual(db.prepare("SELECT outcome FROM handoffs WHERE outcome IS NOT NULL ORDER BY rowid")
    .all().map(r => r.outcome), statuses);
  assert.equal(db.prepare("SELECT count(*) AS n FROM notifications").get()?.n, 4);
});

test("the local transport requests run metadata only and never uses the answer credential", async () => {
  const call = localMcp(1234, async () => "read", async (_, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer read");
    const { params } = JSON.parse(String(init?.body));
    assert.equal(params.name, "t3_thread_read");
    assert.deepEqual(params.arguments, { environmentId: "remote", threadId: "mcp:worker",
      limit: 1, maxCharsPerItem: 1, afterPosition: 2147483647, runLimit: 50 });
    return Response.json({ id: 1, result: { structuredContent: metadata } });
  }, "answer");
  await assert.rejects(call("tools/call", { name: "t3_thread_read", arguments: { threadId: "worker" } }));
  assert.equal((await new T3(call, "remote").runOutcome("mcp:worker", run, "remote"))?.status, "completed");
});
