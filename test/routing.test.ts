import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Bridge } from "../src/bridge.js";
import { localMcp } from "../src/host.js";
import { publisher, type Notice, type Publish } from "../src/publish.js";
import { Router, machines } from "../src/routing.js";
import { Inbox, Machine, owner, reply, ticket } from "../src/simulation.js";
import { T3 } from "../src/t3.js";

const host = { alias: "desktop", environmentId: "remote", projects: { project: "example" } };
const row = { threadId: ticket.threadId, latestRunId: "one", status: "running", projectId: "project",
  updatedAt: new Date(1000).toISOString(), waitingForInput: false, providerInstanceId: "codex",
  createdBy: "user", creationSource: "web", model: "example-model", title: "Fix file uploads", link: "https://invalid.test" };
function fixture() {
  const machine = new Machine();
  const data = { rows: [row], offline: false, broken: "" };
  const sent: { channel: string; notice: Notice; message?: string }[] = [];
  const publish: Publish = async (channel, notice, message) => {
    if (data.broken === channel) throw new Error("not delivered");
    sent.push({ channel, notice, message });
    return message ?? String(sent.length);
  };
  const t3 = new T3(async (method, params) => {
    const { name, arguments: args } = params as {
      name: string; arguments: { environmentId: string; statuses?: string[] };
    };
    assert.equal(args.environmentId, "remote");
    if (data.offline) throw new Error("offline");
    if (name !== "t3_thread_list") return machine.call(method, params);
    const threads = data.rows.filter(r => !args.statuses || args.statuses.includes(r.status));
    return { threads, nextCursor: null };
  }, "remote");
  return { t3, machine, data, sent, publish };
}

test("one overview excludes private work and survives completion, retry and restart", async t => {
  const { t3, data, sent, publish } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "router-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, "state.sqlite");
  let router = new Router(path, publish);
  data.rows.push({ ...row, threadId: "old", status: "completed" }, { ...row, threadId: "dm", projectId: "private" });
  const tick = async () => { await router.sync(host, t3, undefined, "private"); await router.flush(); };
  await tick();
  assert.deepEqual(sent.map(s => s.channel), ["active-tasks"]);
  assert.doesNotMatch(JSON.stringify(sent), /private|everyone|invalid.test|\/dm/);
  assert.ok(sent[0]?.notice.description.includes("https://app.t3.codes/threads/remote/thread-1"));
  assert.match(sent[0]!.notice.description, /Fix file uploads.*\nexample · desktop · example-model/);
  router.close();
  assert.throws(() => new Router(path, publish, "another destination"));
  router = new Router(path, publish);
  data.rows[1] = { ...data.rows[1]!, updatedAt: new Date(2000).toISOString() };
  await tick();
  assert.equal(sent.length, 1);
  data.rows[0] = { ...row, status: "completed" };
  data.broken = "active-tasks";
  await assert.rejects(tick(), /Pending/);
  assert.equal(sent.length, 1);
  router.close();
  router = new Router(path, publish);
  data.broken = "";
  await tick();
  await tick();
  assert.equal(sent.length, 2);
  assert.equal(sent.at(-1)?.message, "1");
  assert.equal(sent.at(-1)?.notice.description, "No active tasks.");
  router.close();
});

test("activity timestamps and page reordering alone never edit the overview", async () => {
  const { t3, data, sent, publish } = fixture();
  const router = new Router(":memory:", publish);
  data.rows.push({ ...row, threadId: "another", title: "Check file limits" });
  await router.sync(host, t3);
  await router.flush();
  data.rows.reverse();
  data.rows[0]!.updatedAt = new Date(3000).toISOString();
  await router.sync(host, t3);
  await router.flush();
  assert.equal(sent.length, 1);
  router.close();
});

test("linked questions reach only the owner DM and a reply targets the same host", async () => {
  const { t3, machine, data, sent, publish } = fixture();
  const router = new Router(":memory:", publish);
  const inbox = new Inbox();
  const bridge = new Bridge(":memory:", owner, inbox, new Map([[host.alias, { t3, shareQuestions: true }]]));
  data.rows = [{ ...row, waitingForInput: true }];
  machine.ask();
  await router.sync(host, t3, bridge);
  await router.flush();
  assert.match(inbox.messages.get("1")!.content, /Which format/);
  assert.doesNotMatch(JSON.stringify(sent), /Which format|CSV|JSON/);
  assert.equal(sent[1]?.channel, "needs-attention");
  assert.equal(await bridge.reply(reply("1", "2")), "accepted");
  assert.deepEqual(machine.answers, [{ format: "JSON" }]);
  machine.ask({ ...ticket, requestId: "next" });
  await router.sync(host, t3, bridge);
  machine.resolve({ ...ticket, requestId: "next" });
  data.rows = [row];
  await router.sync(host, t3, bridge);
  await router.flush();
  assert.match(inbox.messages.get("2")!.content, /Closed/);
  assert.match(sent.find(s => s.message === "2")!.notice.description, /All clear/);
  assert.equal(await bridge.reply(reply("2", "1")), "ignored");
  await bridge.close();
  router.close();
});

test("second approval in one run gets a fresh DM, repeated scans and restarts do not", async t => {
  const { t3, data, publish } = fixture();
  const dir = mkdtempSync(join(tmpdir(), "approvals-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const router = new Router(":memory:", publish);
  const inbox = new Inbox();
  const open = () => new Bridge(join(dir, "events.sqlite"), owner, inbox, new Map([[host.alias, { t3 }]]));
  let bridge = open();
  const tick = () => router.sync(host, t3, bridge);
  data.rows = [{ ...row, waitingForInput: true }];
  await tick();
  await bridge.close();
  bridge = open();
  try {
    await tick();
    assert.equal(inbox.messages.size, 1);
    data.rows = [row];
    await tick();
    assert.match(inbox.messages.get("1")!.content, /Closed/);
    data.rows = [{ ...row, waitingForInput: true }];
    await tick();
    await tick();
    assert.equal(inbox.messages.size, 2);
    assert.match(inbox.messages.get("2")!.content, /permission request/);
    assert.equal(await bridge.reply(reply("2", "yes")), "ignored");
  } finally {
    await bridge.close();
    router.close();
  }
});

test("renaming a historical run beyond page one stays quiet, new routine runs stay quiet", async () => {
  const { sent, publish } = fixture();
  const router = new Router(":memory:", publish);
  const history = Array.from({ length: 26 }, (_, n) => ({
    ...row, threadId: "thread-" + n, status: "completed", updatedAt: new Date(1000 - n).toISOString(),
  }));
  const t3 = new T3(async (_, params) => {
    const { cursor = 0, statuses } = (params as { arguments: { cursor?: number; statuses?: string[] } }).arguments;
    if (statuses) return { threads: [], nextCursor: null };
    return { threads: history.slice(cursor, cursor + 25), nextCursor: cursor ? null : 25 };
  });
  const tick = async () => { await router.sync(host, t3); await router.flush(); };
  await tick();
  history.unshift({ ...history.pop()!, title: "Renamed", updatedAt: new Date(2000).toISOString() });
  await tick();
  assert.deepEqual(sent.map(s => s.channel), []);
  history[0] = { ...history[0]!, latestRunId: "two", updatedAt: new Date(3000).toISOString() };
  await tick();
  assert.deepEqual(sent.map(s => s.channel), []);
  router.close();
});

test("a T3 access refusal sends the owner to T3 without retrying or leaking the error", async () => {
  const inbox = new Inbox();
  let dispatches = 0;
  const call = localMcp(4444, async () => "fixture", async (_, init) => {
    const { action } = JSON.parse(String(init?.body)).params.arguments;
    if (action === "respond") {
      dispatches++;
      const text = JSON.stringify({ code: "runtime_mode_escalation_denied", message: "private details" });
      return Response.json({ id: 1, result: { isError: true, content: [{ type: "text", text }] } });
    }
    const structuredContent = action === "list" ? { requestIds: [ticket.requestId] } :
      { requestId: ticket.requestId, questions: [{ id: "food", question: "Snack?", options: [] }] };
    return Response.json({ id: 1, result: { structuredContent } });
  });
  const bridge = new Bridge(":memory:", owner, inbox, new Map([[host.alias,
    { t3: new T3(call, host.environmentId), shareQuestions: true }]]));
  await bridge.reconcile(host.alias, [ticket]);
  assert.equal(await bridge.reply(reply("1", "snack")), "denied");
  assert.match(inbox.messages.get("1")!.content, /Answer in T3/);
  assert.doesNotMatch(inbox.messages.get("1")!.content, /private details/);
  assert.equal(await bridge.reply(reply("1", "snack")), "ignored");
  assert.equal(dispatches, 1);
  await bridge.close();
});

test("debounce outages, report recovery and route failed runs between scans", async () => {
  const { t3, data, sent, publish } = fixture();
  const router = new Router(":memory:", publish);
  data.rows = [];
  await router.sync(host, t3);
  await router.flush();
  data.offline = true;
  for (let i = 0; i < 4; i++) {
    await assert.rejects(router.sync(host, t3));
    await router.flush();
    assert.equal(sent.length, i < 2 ? 0 : 1);
  }
  data.offline = false;
  data.rows = [{ ...row, projectId: "unknown", status: "failed" }];
  await router.sync(host, t3);
  await router.flush();
  assert.deepEqual(sent.map(s => s.channel), ["needs-attention","needs-attention"]);
  assert.equal(sent[1]?.message, "1");
  assert.equal(sent[1]?.notice.description, "All clear.");
  data.rows = [row];
  await router.sync(host, t3);
  data.rows = [{ ...row, status: "failed" }];
  await router.sync(host, t3);
  await router.sync(host, t3);
  await router.flush();
  assert.match(sent.at(-1)!.notice.description, /Failed/);
  router.close();
});

test("snapshots reject partial results and collect every active page", async () => {
  const { publish, sent } = fixture();
  const router = new Router(":memory:", publish);
  let broken = true;
  const t3 = new T3(async (_, params) => {
    const { cursor, statuses } = (params as { arguments: { cursor?: number; statuses?: string[] } }).arguments;
    if (!statuses) return { threads: [], nextCursor: null };
    if (!cursor) return { threads: [row], nextCursor: 1 };
    return { threads: [{ ...row, threadId: "other" }], nextCursor: broken ? 1 : null };
  });
  await assert.rejects(router.sync(host, t3));
  await router.flush();
  assert.equal(sent.length, 0);
  broken = false;
  await router.sync(host, t3);
  await router.flush();
  assert.equal(sent.filter(s => s.channel === "active-tasks").length, 1);
  assert.match(sent[0]!.notice.description, /remote\/other/);
  router.close();
  assert.throws(() => machines([host, host], "desktop"));
  assert.throws(() => machines([host], "other"));
});

test("webhook sends and edits require a private channel and the pinned bot, owner, guild and hook", async () => {
  const target = { guildId: "100000000000000", botId: "200000000000000", ownerId: "300000000000000" };
  const route = { channelId: "400000000000000", webhookId: "500000000000000" };
  const manifest = { ...target, routes: { example: route }, identities: { codex: "Agent" } };
  const guild = { id: target.guildId, owner_id: target.ownerId };
  const channel = { id: route.channelId, guild_id: guild.id, name: "example", type: 0,
    parent_id: "600000000000000", permission_overwrites: [
      { id: guild.id, type: 0, deny: "1024", allow: "0" },
      { id: target.botId, type: 1, deny: "0", allow: "1024" },
    ] };
  const hook = { id: route.webhookId, name: "Sloperations", type: 1, user: { id: target.botId },
    channel_id: channel.id, guild_id: guild.id, token: "fixture" };
  let writes = 0;
  const message = "700000000000000";
  const write = async (_: string, options?: { body?: unknown; auth?: boolean }) => {
    writes++;
    assert.equal(options?.auth, false);
    assert.deepEqual((options?.body as { allowed_mentions: unknown }).allowed_mentions, { parse: [] });
    return { id: message, webhook_id: hook.id, channel_id: channel.id };
  };
  const rest = { get: async (url: string) => url.startsWith("/guilds") ? guild :
    url.startsWith("/channels") ? channel : hook, post: write, patch: write };
  assert.throws(() => publisher(rest, target, { ...manifest, guildId: "wrong" }));
  const send = publisher(rest, target, manifest);
  const note = { identity: "codex", title: "Started", description: "safe", color: 1 };
  await send("example", note);
  await send("example", note, message);
  hook.channel_id = "wrong";
  await assert.rejects(send("example", note, message));
  hook.channel_id = channel.id;
  hook.user.id = "wrong";
  await assert.rejects(send("example", note));
  hook.user.id = target.botId;
  guild.owner_id = "wrong";
  await assert.rejects(send("example", note));
  guild.owner_id = target.ownerId;
  channel.permission_overwrites.pop();
  await assert.rejects(send("example", note));
  assert.equal(writes, 2);
});
