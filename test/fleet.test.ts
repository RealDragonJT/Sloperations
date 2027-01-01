import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Bridge } from "../src/bridge.js";
import { Fleet } from "../src/fleet.js";
import { localMcp } from "../src/host.js";
import { operation } from "../src/operations.js";
import type { Notice } from "../src/publish.js";
import { Router } from "../src/routing.js";
import { Inbox, Machine, owner, reply } from "../src/simulation.js";
import { T3, type Call } from "../src/t3.js";

const host = { alias: "local", environmentId: "first" };
const task = { threadId: "one", status: "running", projectId: "p", latestRunId: "run",
  waitingForInput: false, updatedAt: new Date().toISOString(), parentThreadId: "other",
  title: "Review @everyone project at /private/path with credentials" };

test("direct links and paginated projects discover status routes without importing question policy", async () => {
  let expired = false;
  let interrupted = false;
  const call: Call = async (_, input) => {
    const { name, arguments: args } = input as { name: string; arguments: { cursor: number; environmentId?: string } };
    if (name === "t3_environment_links") {
      assert.equal(args.environmentId, undefined);
      return { links: [{ environmentId: "second", label: "secret label", status: expired ? "expired" : "reachable" }] };
    }
    if (name === "t3_thread_list") return { threads: [task], nextCursor: null };
    assert.equal(name, "t3_project_list");
    if (args.cursor && interrupted) throw new Error("offline");
    return args.cursor ? { projects: [{ id: "p", title: "Example" }], nextCursor: null } :
      { projects: [{ id: "x", title: "secret project" }, { id: "y", title: "example", archivedAt: "date" }],
        nextCursor: 1 };
  };
  const api = new T3(call);
  const registry = new Fleet(api, call, [{ host: { ...host }, api, automatic: false }], ["example"]);
  assert.ok(await registry.discover());
  const m = registry.members.get("second")!;
  assert.deepEqual(m.host.discovered, { x: "miscellaneous", p: "example" });
  assert.equal(m.host.shareQuestions, undefined);
  assert.equal(m.host.questionChannels, undefined);
  assert.equal(m.automatic, true);
  assert.doesNotMatch(JSON.stringify(m.host), /secret/);
  interrupted = true;
  assert.equal(await registry.discover(), false);
  assert.equal(m.host.discovered?.p, "example");
  const sent: Notice[] = [];
  const router = new Router(":memory:", async (_, n) => { sent.push(n); return "a"; });
  await router.sync(m.host, m.api);
  await router.flush();
  assert.match(sent[0]!.title, /example/);
  assert.match(sent[0]!.description, /Delegated · Code review/);
  assert.doesNotMatch(JSON.stringify(sent), /private|everyone|secret|credentials/);
  router.close();
  interrupted = false;
  expired = true;
  await registry.discover();
  assert.equal(registry.members.size, 1);
  assert.equal(registry.members.has("first"), true);
});

test("a failed link lookup or retirement leaves polling intact until a successful inventory", async () => {
  let mode = "connected";
  const call: Call = async (_, params) => {
    if ("name" in params && params.name === "t3_environment_links") {
      if (mode === "offline") throw new Error("link lookup failed");
      return { links: mode === "removed" ? [] : [{ environmentId: "second", status: "reachable" }] };
    }
    return { projects: [], nextCursor: null };
  };
  const api = new T3(call);
  const fleet = new Fleet(api, call, [{ host: { ...host }, api, automatic: false }], []);
  await fleet.discover();
  mode = "offline";
  await assert.rejects(fleet.discover(() => assert.fail()), /link lookup failed/);
  assert.equal(fleet.members.size, 2);
  mode = "removed";
  await assert.rejects(fleet.discover(() => { throw new Error("database busy"); }), /database busy/);
  assert.equal(fleet.members.size, 2);
  await fleet.discover(hosts => {
    assert.equal(fleet.members.size, 2);
    assert.deepEqual(hosts.map(h => h.environmentId), ["first"]);
  });
  assert.equal(fleet.members.size, 1);
});

test("a route change edits the previous project message and only completes the current one", async () => {
  const cards = new Map<string, Notice>();
  const router = new Router(":memory:", async (channel, n, id) => {
    if (cards.has(channel)) assert.equal(id, channel);
    cards.set(channel, n);
    return channel;
  });
  let row = { ...task, waitingForInput: true };
  const api = new T3(async () => ({ threads: [row], nextCursor: null }));
  const mapped = { ...host, discovered: { p: "example" } };
  await router.sync(host, api);
  await router.flush();
  assert.match(cards.get("miscellaneous")!.title, /Needs attention/);
  await router.sync(mapped, api);
  await router.flush();
  assert.match(cards.get("miscellaneous")!.title, /Moved/);
  assert.doesNotMatch(cards.get("miscellaneous")!.description, /Check your DMs/);
  assert.match(cards.get("example")!.title, /Needs attention/);
  row = { ...task, status: "completed" };
  await router.sync(mapped, api);
  await router.flush();
  assert.match(cards.get("example")!.title, /Completed/);
  assert.match(cards.get("miscellaneous")!.title, /Moved/);
  router.close();
});

test("undelivered fallback cards are discarded on a move or removal", async () => {
  const sent: string[] = [];
  const router = new Router(":memory:", async channel => { sent.push(channel); return channel; });
  const api = new T3(async () => ({ threads: [task], nextCursor: null }));
  await router.sync(host, api);
  await router.sync({ ...host, discovered: { p: "example" } }, api);
  await router.sync({ alias: "old", environmentId: "old" }, api);
  router.inventory([host]);
  await router.flush();
  assert.deepEqual(sent.sort(), ["active-tasks", "example", "machine-status", "machine-status"]);
  router.close();
});

test("an expired link retires persisted waiting cards after restart and can reconnect", async t => {
  const dir = mkdtempSync(join(tmpdir(), "retire-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, "routing.sqlite");
  const cards = new Map<string, Notice>();
  const open = () => new Router(path, async (channel, n, id) => {
    if (n.title !== "T3 fleet") {
      if (cards.has(channel)) assert.equal(id, channel);
      cards.set(channel, n);
    }
    return channel;
  });
  let router = open();
  const linked = { alias: "host-abcd", environmentId: "second", discovered: { p: "example" } };
  const api = new T3(async () => ({ threads: [{ ...task, waitingForInput: true }], nextCursor: null }));
  router.inventory([host, linked]);
  await router.sync(linked, api);
  await router.flush();
  router.close();
  router = open();
  router.inventory([host]);
  router.close();
  router = open();
  await router.flush();
  for (const channel of ["example", "active-tasks", "needs-attention", "machine-status"]) {
    assert.match(cards.get(channel)!.title, /Inactive/);
    assert.equal(cards.get(channel)!.url, undefined);
  }
  assert.equal(cards.size, 4);
  router.inventory([host, linked]);
  await router.sync(linked, api);
  await router.flush();
  assert.match(cards.get("machine-status")!.title, /Connected/);
  assert.match(cards.get("needs-attention")!.title, /Needs attention/);
  router.close();
});

test("an extended T3 and Discord outage coalesces events and a restart recovers them", async t => {
  const dir = mkdtempSync(join(tmpdir(), "recovery-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, "routing.sqlite");
  const sent: string[] = [];
  let apiDown = false, discordDown = false;
  const open = () => new Router(path, async (channel, n, id) => {
    if (discordDown) throw new Error("unreachable");
    sent.push(channel + "/" + n.title);
    return id || String(sent.length);
  });
  const api = new T3(async () => {
    if (apiDown) throw new Error("offline");
    return { threads: [task], nextCursor: null };
  });
  let router = open();
  await router.sync(host, api);
  await router.flush();
  sent.length = 0;
  apiDown = true;
  discordDown = true;
  for (let i = 0; i < 180; i++) {
    await assert.rejects(router.sync(host, api));
    await router.flush().catch(() => {});
    if (i === 89) { router.close(); router = open(); }
  }
  discordDown = false;
  await router.flush();
  await router.flush();
  apiDown = false;
  await router.sync(host, api);
  await router.flush();
  assert.deepEqual(sent, ["machine-status/local · Unreachable", "machine-status/local · Connected"]);
  router.close();
});

test("concurrent replies with identical T3 IDs stay bound to their machine", async () => {
  const a = new Machine(120_000), b = new Machine(120_000);
  const inbox = new Inbox();
  const bridge = new Bridge(":memory:", owner, inbox, new Map([
    ["a", { t3: a.t3, shareQuestions: true }], ["b", { t3: b.t3, shareQuestions: true }],
  ]));
  const sync = () => Promise.all([bridge.sync("a"), bridge.sync("b")]);
  await sync();
  a.ask(); b.ask();
  await sync();
  await Promise.all([bridge.reply(reply("2", "2")), bridge.reply(reply("1", "1")),
    bridge.reply(reply("2", "1"))]);
  assert.deepEqual(a.answers, [{ format: "CSV" }]);
  assert.deepEqual(b.answers, [{ format: "JSON" }]);
  await sync();
  assert.equal(inbox.messages.size, 2);
  for (const m of inbox.messages.values()) assert.match(m.content, /Closed/);
  await bridge.close();
});

test("expired read session refreshes on the next call without replay", async () => {
  let issue = 0, calls = 0;
  const call = localMcp(4444, async () => String(++issue), async () => {
    calls++;
    return calls === 1 ? new Response(null, { status: 401 }) :
      Response.json({ id: 1, result: { structuredContent: { links: [] } } });
  });
  const api = new T3(call);
  await assert.rejects(api.links());
  assert.equal(calls, 1);
  assert.deepEqual(await api.links(), []);
  assert.equal(issue, 2);
});

test("operation spool persists before removal, deduplicates and rejects unsafe data", async t => {
  const dir = mkdtempSync(join(tmpdir(), "events-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const path = join(dir, "spool.sqlite");
  const channels: string[] = [];
  const open = () => new Router(path, async channel => { channels.push(channel); return "id"; });
  let router = open();
  const file = join(dir, "release-1.json");
  const data = JSON.stringify({ kind: "deployed", revision: "abcdef00", target: "example-preview" });
  writeFileSync(file, data);
  writeFileSync(join(dir, "os.json"), JSON.stringify({ kind: "os", count: 5, target: "local" }));
  writeFileSync(join(dir, "bad.json"), JSON.stringify({ kind: "os", target: "@everyone" }));
  assert.throws(() => router.collect(dir));
  assert.deepEqual(readdirSync(dir).filter(f => f.endsWith(".json")), ["bad.json"]);
  router.close();
  router = open();
  await router.flush();
  writeFileSync(file, data);
  assert.throws(() => router.collect(dir));
  await router.flush();
  assert.deepEqual(channels.sort(), ["deployments", "maintenance"]);
  assert.throws(() => operation({ kind: "unknown", target: "t" }));
  assert.throws(() => operation({ kind: "branch", target: "t", revision: "private text" }));
  assert.match(operation({ kind: "branch", target: "example" }).notice.title, /branch changed/);
  router.close();
});
