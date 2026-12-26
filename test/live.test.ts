import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Coordinator } from "../src/coordinator.js";
import { localMcp, type Cli } from "../src/host.js";
import { T3 } from "../src/t3.js";

const config = { userId: "owner", dmChannelId: "private", project: "space", provider: "provider", model: "model",
  eventsReady: () => true };
const message = { id: "one", type: 0, author: { id: config.userId }, channel_id: config.dmChannelId, content: "hi" };

test("startup and failed initial sync cannot launch work before event tracking is ready", async () => {
  let initialized = false;
  let launches = 0;
  const replies: string[] = [];
  const send = async (text: string) => { replies.push(text); };
  const settings = { ...config, eventsReady: () => initialized };
  const coordinator = new Coordinator(":memory:", settings, async () => {
    launches++;
    return JSON.stringify({ threadId: "chat", status: "completed", reply: "hello" });
  });
  try {
    await coordinator.receive(message, send);
    await coordinator.receive({ ...message, id: "retry" }, send);
    assert.equal(launches, 0);
    assert.equal(replies.length, 2);
    assert.match(replies[0]!, /sync/i);
    initialized = true;
    await coordinator.receive({ ...message, id: "new" }, send);
    assert.equal(launches, 1);
    assert.equal(replies.at(-1), "hello");
  } finally {
    await coordinator.close();
  }
});

test("a private DM starts a single conversation and resumes across restarts", async () => {
  const root = mkdtempSync(join(tmpdir(), "conversation-"));
  const path = join(root, "test.sqlite");
  const calls: string[][] = [];
  const replies: string[] = [];
  const send = async (s: string) => { replies.push(s); };
  const run: Cli = async (args, input) => {
    calls.push(args);
    if (args[1] === "show") return JSON.stringify({ thread: { threadId: "dedicated", pendingRequestCount: 0 } });
    assert.ok(input?.endsWith("hi"));
    assert.ok(!args.includes("hi"));
    return JSON.stringify({ threadId: "dedicated", status: "completed", reply: "hello" });
  };
  let coordinator = new Coordinator(path, config, run);
  try {
    await Promise.all([coordinator.receive(message, send), coordinator.receive(message, send)]);
    await coordinator.close();
    coordinator = new Coordinator(path, config, run);
    await coordinator.receive(message, send);
    await coordinator.receive({ ...message, id: "two" }, send);
    assert.deepEqual(calls.map(args => args.slice(0, 3)), [
      ["thread", "start", "space"], ["thread", "show", "dedicated"], ["thread", "send", "dedicated"],
    ]);
    assert.deepEqual(replies, ["hello", "hello"]);
  } finally {
    await coordinator.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("server, foreign, bot, webhook, forwarded and quoted messages cannot start work", async () => {
  const coordinator = new Coordinator(":memory:", config, async () => assert.fail("Unexpected T3 call"));
  for (const patch of [
    { author: { id: "someone" } }, { author: { id: "owner", bot: true } },
    { guild_id: "guild" }, { channel_id: "other" }, { webhook_id: "webhook" },
    { type: 19 }, { message_reference: { type: 1 } }, { content: " " },
  ]) {
    await coordinator.receive({ ...message, ...patch }, async () => assert.fail("Unexpected reply"));
  }
  await coordinator.close();
});

test("a failed launch cannot silently create a second thread", async () => {
  let calls = 0;
  const coordinator = new Coordinator(":memory:", config, async () => {
    calls++;
    throw new Error("timeout");
  });
  const send = async () => assert.fail();
  await assert.rejects(coordinator.receive(message, send), /timeout/);
  await assert.rejects(coordinator.receive({ ...message, id: "two" }, send), /Unconfirmed/);
  assert.equal(calls, 1);
  await coordinator.close();
});

test("ordinary chat cannot answer a pending coordinator question", async () => {
  const coordinator = new Coordinator(":memory:", config, async args => {
    if (args[1] === "start") return JSON.stringify({ status: "waiting", threadId: "chat" });
    assert.equal(args[1], "show");
    return JSON.stringify({ thread: { threadId: "chat", pendingRequestCount: 1 } });
  });
  await coordinator.receive(message, async () => assert.fail());
  await coordinator.receive({ ...message, id: "two" }, async text => assert.match(text, /pending/));
  await coordinator.close();
});

test("local MCP only sends scoped calls to loopback and decodes structured results", async () => {
  let auth = 0;
  const call = localMcp(4444, async args => {
    auth++;
    assert.ok(args.includes("orchestration:read") && args.includes("orchestration:operate"));
    return "fixture";
  }, async (url, init) => {
    assert.equal(url, "http://127.0.0.1:4444/mcp");
    assert.equal(init?.redirect, "error");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer fixture");
    const request = JSON.parse(String(init?.body));
    assert.equal(headers.get("mcp-method"), request.method);
    assert.equal(headers.get("mcp-name"), request.params.name);
    return Response.json({ id: 1, result: request.method === "events/poll"
      ? { cursor: "a", events: [], truncated: false, hasMore: false }
      : { structuredContent: { requestIds: ["q"] } } });
  });
  const api = new T3(call);
  assert.equal((await api.poll("thread.needs_input", null)).cursor, "a");
  assert.equal(await api.isPending({ threadId: "thread", requestId: "q" }), true);
  await assert.rejects(call("tools/call", { name: "t3_thread_send" }), /Unsupported/);
  assert.equal(auth, 1);
});

test("MCP tool errors cannot be mistaken for a successful response", async () => {
  const call = localMcp(4444, async () => "fixture", async () =>
    Response.json({ id: 1, result: { isError: true, structuredContent: { sequence: 8 } } }));
  await assert.rejects(call("tools/call", { name: "t3_pending_request" }), /failed/);
});
