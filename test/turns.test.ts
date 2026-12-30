import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Coordinator } from "../src/coordinator.js";
import { finalReply, localMcp, type Cli } from "../src/host.js";
import { activityPage, ResponseDenied, T3, type Progress } from "../src/t3.js";
import { Turns, type TurnApi } from "../src/turns.js";

type Run = { id: string; ordinal: number; status: string; reply?: string };
type Item = { messageId: string; runId: string; read: boolean };

// Models what a live T3 server does with queued, steered and late messages.
class Host implements TurnApi {
  runs: Run[] = [];
  items: Item[] = [];
  prompts = new Map<string, string>();
  steers: [string, string][] = [];
  pending = 0;
  working = false;
  queueDM: TurnApi["queueDM"] = async (_, id, prompt) => this.enqueue(id, prompt);
  steerDM: TurnApi["steerDM"] = async (_, queued, target) => { this.promote(queued, target); };

  enqueue(id: string, prompt = "") {
    const messageId = "m:" + id;
    if (!this.prompts.has(messageId)) {
      this.prompts.set(messageId, prompt);
      this.add(messageId);
    }
    return { messageId, runId: this.origin.get(messageId)! };
  }
  private origin = new Map<string, string>();
  private holder = new Map<string, string>();
  private add(messageId: string) {
    const run = { id: "r" + (this.runs.length + 1), ordinal: this.runs.length + 1, status: "queued" };
    this.runs.push(run);
    if (!this.origin.has(messageId)) this.origin.set(messageId, run.id);
    this.holder.set(run.id, messageId);
    this.next();
  }
  get current() { return this.runs.find(r => r.status === "running" || r.status === "starting"); }
  private next() {
    if (this.current) return;
    const run = this.runs.find(r => r.status === "queued");
    if (!run) return;
    run.status = "running";
    this.items.push({ messageId: this.holder.get(run.id)!, runId: run.id, read: true });
  }
  promote(queued: string, target: string) {
    const from = this.runs.find(r => r.id === queued)!, to = this.runs.find(r => r.id === target)!;
    if (to.status !== "running" || from.status !== "queued" || this.pending) throw new Error("MCP call failed");
    from.status = "cancelled";
    this.steers.push([queued, target]);
    this.items.push({ messageId: this.holder.get(queued)!, runId: target, read: false });
  }
  read() { for (const item of this.items) item.read = true; }
  // Unread steers move to a new run under the same message ID.
  finish(reply: string, status = "completed") {
    const run = this.current!;
    Object.assign(run, { status, reply });
    const late = this.items.filter(i => i.runId === run.id && !i.read);
    this.items = this.items.filter(i => !late.includes(i));
    for (const item of late) this.add(item.messageId);
    this.next();
  }
  hidden = new Set<string>();
  async progress(_ = "", seek: readonly string[] = []): Promise<Progress> {
    return { active: this.current?.id, pending: this.pending,
      runs: new Map(this.runs.map(r => [r.id, { ordinal: r.ordinal, status: r.status }])),
      messages: new Map(this.items.filter(i => seek.length || !this.hidden.has(i.messageId)).map(i => [i.messageId, { runId: i.runId, read: i.read }])) };
  }
  async waitRun(_: string, id: string, _ms: number, settled = false) {
    const run = this.runs.find(r => r.id === id)!;
    const done = !["queued", "starting", "running"].includes(run.status) && !(settled && this.working);
    const result = this.runs.findLast(r => r.status === "completed");
    return { timedOut: !done, status: run.status, runId: id, resultRunId: settled && done ? result?.id : undefined };
  }
  reply = async (_: string, id: string) => this.runs.find(r => r.id === id)?.reply ?? "";
}

async function until(ready: () => boolean) {
  for (let i = 0; i < 2000 && !ready(); i++) await sleep(1);
  assert.ok(ready(), "Timed out");
}

function setup() {
  const host = new Host(), sent: string[] = [], reports: string[] = [];
  const turns = new Turns(host, host.reply, r => reports.push(r), { pace: 1, missing: 40 });
  const dm = async (id: string, alone = false) =>
    (await turns.submit("chat", id, id, alone, async text => { sent.push(text); })).done;
  return { host, sent, reports, turns, dm };
}

test("rapid follow-ups join the DM they follow, in order, with one delivery", async () => {
  const { host, sent, turns, dm } = setup();
  const all = [dm("a"), dm("b"), dm("c")];
  await until(() => host.steers.length === 2);
  assert.deepEqual(host.steers, [["r2", "r1"], ["r3", "r1"]]);
  await sleep(10);
  assert.deepEqual(sent, []);
  host.read();
  host.finish("everything");
  await Promise.all(all);
  assert.deepEqual(sent, ["everything"]);
  assert.equal(turns.active, false);
});

test("a steer refused while the turn starts is retried without changing order", async () => {
  const { host, sent, dm } = setup();
  let refusals = 0;
  host.steerDM = async (_, queued, target) => {
    if (refusals++ < 3) throw new Error("Not running yet");
    host.promote(queued, target);
  };
  const all = [dm("a"), dm("b"), dm("c")];
  await until(() => host.steers.length === 2);
  assert.deepEqual(host.steers.map(s => s[0]), ["r2", "r3"]);
  host.read();
  host.finish("one");
  await Promise.all(all);
  assert.deepEqual(sent, ["one"]);
});

test("a follow-up that misses the turn keeps its own reply", async () => {
  const { host, sent, dm } = setup();
  host.steerDM = async () => { throw new Error("Completed"); };
  const all = [dm("a"), dm("b")];
  await sleep(10);
  host.finish("first");
  await until(() => sent.length === 1);
  host.finish("second");
  await Promise.all(all);
  assert.deepEqual(sent, ["first", "second"]);
});

test("steers accepted but never read are answered once from their new turn", async () => {
  const { host, sent, dm } = setup();
  const all = [dm("a"), dm("b"), dm("c")];
  await until(() => host.steers.length === 2);
  host.items.find(i => i.messageId === "m:b")!.read = true;
  host.finish("a and b");
  await until(() => sent.length === 1);
  assert.equal(host.current?.id, "r4");
  host.finish("c");
  await Promise.all(all);
  assert.deepEqual(sent, ["a and b", "c"]);
});

test("a requeued steer waiting behind other work is found when it starts", async () => {
  const { host, sent, dm } = setup();
  const all = [dm("a"), dm("b")];
  await until(() => host.steers.length === 1);
  host.enqueue("callback");
  host.finish("a");
  await until(() => sent.length === 1);
  assert.equal(host.current?.id, "r3");
  await sleep(10);
  host.finish("private callback");
  host.finish("b");
  await Promise.all(all);
  assert.deepEqual(sent, ["a", "b"]);
});

test("unrelated work is never steered and its reply is never delivered", async () => {
  const { host, sent, dm } = setup();
  host.enqueue("callback");
  const all = [dm("a"), dm("b")];
  await sleep(15);
  assert.deepEqual(host.steers, []);
  host.finish("private callback");
  // Once the owner's own turn starts, its follow-up joins that turn only.
  await until(() => host.steers.length === 1);
  assert.deepEqual(host.steers, [["r3", "r2"]]);
  host.read();
  host.finish("both");
  await Promise.all(all);
  assert.deepEqual(sent, ["both"]);
});

test("lost receipts neither repeat nor drop a message", async () => {
  const { host, sent, dm } = setup();
  let lost = 0;
  host.queueDM = async (_, id, prompt) => {
    const sent = host.enqueue(id, prompt);
    if (lost++ < 1) throw new Error("Timeout");
    return sent;
  };
  host.steerDM = async (_, queued, target) => { host.promote(queued, target); throw new Error("Timeout"); };
  const all = [dm("a")];
  await until(() => host.runs.length === 1 && lost === 2);
  all.push(dm("b"));
  await until(() => host.steers.length === 1);
  await sleep(10);
  assert.equal(host.steers.length, 1);
  host.read();
  host.finish("done");
  await Promise.all(all);
  assert.equal(host.runs.length, 2);
  assert.deepEqual(sent, ["done"]);
});

test("a follow-up waits while a question is open", async () => {
  const { host, sent, dm } = setup();
  host.pending = 1;
  let tries = 0;
  host.steerDM = async (_, queued, target) => { tries++; host.promote(queued, target); };
  const all = [dm("a"), dm("b")];
  await sleep(15);
  assert.equal(tries, 0);
  host.pending = 0;
  await until(() => host.steers.length === 1);
  host.read();
  host.finish("done");
  await Promise.all(all);
  assert.deepEqual(sent, ["done"]);
});

test("a question discussion and a DM never share a turn", async () => {
  const { host, sent, dm } = setup();
  const all = [dm("discuss", true), dm("a"), dm("discuss again", true), dm("b")];
  await sleep(15);
  assert.deepEqual(host.steers, []);
  for (const reply of ["1", "2", "3", "4"]) {
    host.finish(reply);
    await until(() => sent.at(-1) === reply);
  }
  await Promise.all(all);
  assert.deepEqual(host.steers, []);
  assert.deepEqual(sent, ["1", "2", "3", "4"]);
});

test("a failed turn reports once and later messages still run", async () => {
  const { host, sent, dm } = setup();
  const first = dm("a"), joined = dm("b");
  await until(() => host.steers.length === 1);
  host.read();
  host.finish("", "failed");
  await assert.rejects(first, /No coordinator reply/);
  await joined;
  const next = dm("c");
  await until(() => host.current?.id === "r3");
  host.finish("ok");
  await next;
  assert.deepEqual(sent, ["ok"]);
});

test("a failed turn does not swallow a steer it never read", async () => {
  const { host, sent, dm } = setup();
  const first = dm("a"), late = dm("b");
  await until(() => host.steers.length === 1);
  host.finish("", "failed");
  await assert.rejects(first, /No coordinator reply/);
  host.finish("b");
  await late;
  assert.deepEqual(sent, ["b"]);
});

test("an unconfirmed steer is reported without holding back the finished reply", async () => {
  const { host, sent, turns, dm } = setup();
  const first = dm("a"), lost = dm("b");
  await until(() => host.steers.length === 1);
  Object.assign(host.current!, { status: "completed", reply: "a" });
  await assert.rejects(lost, /not confirmed/);
  await first;
  assert.deepEqual(sent, ["a"]);
  assert.equal(turns.active, false);
});

test("a steer that scrolls off the newest page is still answered once", async () => {
  const { host, sent, dm } = setup();
  const all = [dm("a"), dm("b")];
  host.hidden.add("m:b");
  await until(() => host.steers.length === 1);
  await sleep(10);
  host.read();
  host.finish("both");
  await Promise.all(all);
  assert.deepEqual(sent, ["both"]);
});

test("progress reads older pages only while a sought message is missing", async () => {
  const reads: (number | undefined)[] = [];
  const item = (messageId: string, status = "completed") => ({ type: "user_message", messageId, runId: "r", status });
  const api = new T3(async (_, params) => {
    const before = (params as { arguments: { beforePosition?: number } }).arguments.beforePosition;
    reads.push(before);
    const page = before === undefined ? [item("new"), item("same", "pending")] : before === 50 ? [item("same")] : [item("old")];
    return { thread: { threadId: "chat", pendingRequestCount: 0, activeRunId: "r" }, items: page,
      recentRuns: [{ runId: "r", ordinal: 1, status: "running" }], earlierPosition: before === undefined ? 50 : before === 50 ? 25 : null };
  });
  await api.progress("chat", ["new"]);
  assert.deepEqual(reads.splice(0), [undefined]);
  const page = await api.progress("chat", ["old"]);
  assert.deepEqual(reads.splice(0), [undefined, 50, 25]);
  assert.equal(page.messages.get("same")?.read, false);
  assert.ok(page.messages.has("old"));
  await api.progress("chat", ["gone"]);
  assert.equal(reads.length, 3);
});

test("a failed Discord delivery is not repeated and does not block later messages", async () => {
  const { host, sent, turns, dm } = setup();
  let posts = 0;
  const { done } = await turns.submit("chat", "a", "a", false, async () => { posts++; throw new Error("Discord"); });
  host.finish("lost");
  await assert.rejects(done, /Discord/);
  const next = dm("b");
  await until(() => !!host.current);
  host.finish("ok");
  await next;
  assert.equal(posts, 1);
  assert.deepEqual(sent, ["ok"]);
});

test("delegated work holds one final reply until a newer DM arrives", async () => {
  const { host, sent, dm } = setup();
  host.working = true;
  const first = dm("a");
  host.finish("started");
  await sleep(10);
  assert.deepEqual(sent, []);
  host.runs.push({ id: "wake", ordinal: 2, status: "completed", reply: "finished" });
  host.working = false;
  await first;
  assert.deepEqual(sent, ["finished"]);

  host.working = true;
  const second = dm("b");
  host.finish("started again");
  await sleep(10);
  const third = dm("c");
  await second;
  assert.deepEqual(sent, ["finished", "started again"]);
  host.working = false;
  host.finish("c");
  await third;
  assert.deepEqual(sent, ["finished", "started again", "c"]);
});

test("a short T3 outage does not lose the reply", async () => {
  const { host, sent, dm } = setup();
  const progress = host.progress.bind(host);
  let failures = 4;
  host.progress = async () => { if (failures-- > 0) throw new Error("Offline"); return progress(); };
  const done = dm("a");
  host.finish("back");
  await done;
  assert.deepEqual(sent, ["back"]);
});

test("shutdown ends promptly without delivering or steering anything else", async () => {
  const { host, sent, reports, turns, dm } = setup();
  const all = [dm("a"), dm("later", true)];
  await sleep(5);
  await turns.close();
  await Promise.all(all);
  assert.deepEqual(sent, []);
  assert.equal(reports.length, 2);
  assert.equal(host.current?.id, "r1");
});

const config = { userId: "owner", dmChannelId: "private", project: "space", provider: "p", model: "m",
  compact: true, eventsReady: () => true };
const snowflake = (at: number) => String(BigInt(at - 1420070400000) << 22n);
const event = (id: string, content: string, extra = {}) =>
  ({ id, type: 0, author: { id: "owner" }, channel_id: "private", content, ...extra });

async function conversation(attachments?: object) {
  const fixture = setup();
  const { host, turns, sent } = fixture;
  const cli: Cli = async args => {
    assert.equal(args[1], "start");
    return JSON.stringify({ threadId: "chat", status: "completed", reply: "hello" });
  };
  const coordinator = new Coordinator(":memory:", { ...config, turns, ...attachments }, cli);
  const receive = (e: ReturnType<typeof event>) => coordinator.receive(e, async text => { sent.push(text); });
  await receive(event("first", "hi"));
  sent.length = 0;
  return { ...fixture, coordinator, receive };
}

test("follow-ups say when they were sent, so later questions stay unanswered", async () => {
  const { host, sent, coordinator, receive } = await conversation();
  const at = Date.now() - 60_000, a = snowflake(at), b = snowflake(at + 1000), c = snowflake(at + 2000);
  const all = [receive(event(a, "Plan it")), receive(event(b, "yes"))];
  await until(() => host.steers.length === 1);
  assert.equal(host.prompts.get("m:" + a), "[Owner DM · auto-reply]\nPlan it");
  const prompt = host.prompts.get("m:" + b)!;
  assert.ok(prompt.startsWith("[Owner DM · auto-reply]\nSent " + new Date(at + 1000).toISOString() + " before your reply"));
  assert.match(prompt, /doesn't answer or approve anything you said or asked after that/);
  assert.ok(prompt.endsWith("\nyes"));
  host.read();
  host.finish("Shall I deploy?");
  await Promise.all(all);
  // Discord can deliver a message after the reply that it predates.
  const late = receive(event(c, "yes"));
  await until(() => host.prompts.has("m:" + c));
  assert.match(host.prompts.get("m:" + c)!, /doesn't answer or approve/);
  host.finish("Noted");
  await late;
  const fresh = snowflake(Date.now() + 1000);
  const answer = receive(event(fresh, "yes, deploy"));
  await until(() => host.prompts.has("m:" + fresh));
  assert.equal(host.prompts.get("m:" + fresh), "[Owner DM · auto-reply]\nyes, deploy");
  host.finish("Deploying");
  await answer;
  assert.deepEqual(sent, ["Shall I deploy?", "Noted", "Deploying"]);
  await coordinator.close();
});

test("a slow upload keeps its caption and its place before later follow-ups", async () => {
  let ready!: () => void;
  const downloaded = new Promise<void>(resolve => { ready = resolve; });
  const { host, sent, coordinator, receive } = await conversation({ attachments: {
    receive: async () => { await downloaded; return { prompt: "FILES\n", issues: [] }; },
  } });
  const all = [receive(event("a", "Look")), receive(event("b", "caption", { attachments: [{ id: "1" }] })),
    receive(event("c", "then this")), receive(event("c", "then this"))];
  await until(() => host.runs.length === 1);
  await sleep(10);
  assert.equal(host.runs.length, 1);
  ready();
  await until(() => host.steers.length === 2);
  assert.deepEqual([...host.prompts.keys()], ["m:a", "m:b", "m:c"]);
  assert.match(host.prompts.get("m:b")!, /FILES\ncaption$/);
  host.read();
  host.finish("done");
  await Promise.all(all);
  assert.deepEqual(sent, ["done"]);
  await coordinator.close();
});

test("a DM sent during other work queues with its time, and a refused grant uses the CLI queue", async () => {
  const { host, sent, coordinator, receive } = await conversation();
  host.enqueue("callback");
  const queued = receive(event("a", "hi"));
  await until(() => host.prompts.has("m:a"));
  assert.match(host.prompts.get("m:a")!, /\nSent while you were on other work\. It doesn't answer/);
  host.finish("private");
  host.finish("hello");
  await queued;
  assert.deepEqual(sent, ["hello"]);
  host.pending = 1;
  await receive(event("b", "yes"));
  assert.match(sent.at(-1)!, /pending request/);
  assert.ok(!host.prompts.has("m:b"));
  host.pending = 0;
  await coordinator.close();

  const calls: string[] = [], reports: string[] = [], replies: string[] = [];
  const denied = new Turns({ progress: () => host.progress(), queueDM: async () => { throw new ResponseDenied(); } } as unknown as TurnApi, host.reply);
  const fallback = new Coordinator(":memory:", { ...config, turns: denied, report: r => reports.push(r) }, async args => {
    calls.push(args[1]!);
    return JSON.stringify({ threadId: "chat", status: "completed", reply: "ok" });
  });
  for (const id of ["1", "2"]) await fallback.receive(event(id, "hi"), async text => { replies.push(text); });
  assert.deepEqual(calls, ["start", "send"]);
  assert.deepEqual(replies, ["ok", "ok"]);
  assert.equal(reports.length, 1);
  await fallback.close();
});

test("a voice note steers with its own mark and never falls back to the CLI", async () => {
  const attachments = { receive: async () => ({ prompt: "FILES\n", issues: [] }) };
  const note = { flags: 8192, attachments: [{ id: "1", content_type: "audio/ogg" }] };
  const { host, sent, coordinator, receive } = await conversation({ attachments, compact: true });
  const all = [receive(event("a", "Look")), receive(event("b", "", note))];
  await until(() => host.steers.length === 1);
  assert.match(host.prompts.get("m:a")!, /^\[Owner DM · auto-reply\]\n/);
  assert.match(host.prompts.get("m:b")!, /^\[Owner DM · voice note · auto-reply\]\n[^]*FILES\n$/);
  host.read();
  host.finish("done");
  await Promise.all(all);
  assert.deepEqual(sent, ["done"]);
  await coordinator.close();

  const calls: string[] = [];
  const denied = new Turns({ progress: () => host.progress(), queueDM: async () => { throw new ResponseDenied(); } } as unknown as TurnApi, host.reply);
  const strict = new Coordinator(":memory:", { ...config, attachments, turns: denied }, async args => {
    calls.push(args[1]!);
    return JSON.stringify({ threadId: "chat", status: "completed", reply: "ok" });
  });
  await strict.receive(event("1", "hi"), async () => {});
  await assert.rejects(strict.receive(event("2", "", note), async () => {}));
  assert.deepEqual(calls, ["start"]);
  await strict.close();
});

test("the dedicated grant is pinned to steering one conversation", async () => {
  const seen: [string, string][] = [];
  const transport = (grant?: string, thread?: () => string | undefined) => localMcp(1234, async () => "session", async (_, init) => {
    const { params } = JSON.parse(String(init?.body));
    seen.push([params.name, new Headers(init?.headers).get("authorization")!]);
    const { threadId } = params.arguments;
    return Response.json({ id: 1, result: { structuredContent: params.name === "t3_thread_send"
      ? { threadId, messageId: "m", runId: "r" } : params.name === "t3_thread_wait"
      ? { threadId, runId: "r", status: "completed", timedOut: false }
      : { thread: { threadId, pendingRequestCount: 0, activeRunId: null }, items: [], recentRuns: [] } } });
  }, grant, undefined, thread);
  const call = transport("grant", () => "chat"), api = new T3(call);
  assert.deepEqual(await api.queueDM("chat", "1", "hi"), { messageId: "m", runId: "r" });
  await api.steerDM("chat", "r2", "r1");
  await api.waitRun("chat", "r", 2000, true);
  await api.progress("chat");
  assert.deepEqual(seen, [["t3_thread_send", "Bearer grant"], ["t3_queue", "Bearer grant"],
    ["t3_thread_wait", "Bearer session"], ["t3_thread_read", "Bearer session"]]);

  const send = { threadId: "chat", message: "hi", mode: "queue", clientRequestId: "1" };
  const steer = { threadId: "chat", action: "promote_to_steer", queuedRunId: "r2", targetRunId: "r1" };
  const refused = (name: string, args: object, via = call) =>
    assert.rejects(via("tools/call", { name, arguments: args }), /Unsupported/);
  for (const patch of [{ threadId: "other" }, { mode: "steer" }, { mode: "restart" }, { environmentId: "x" },
    { freshContext: true }, { clientRequestId: undefined }]) await refused("t3_thread_send", { ...send, ...patch });
  for (const patch of [{ threadId: "other" }, { action: "cancel" }, { action: "edit", text: "x" },
    { targetRunId: undefined }, { environmentId: "x" }]) await refused("t3_queue", { ...steer, ...patch });
  await refused("t3_thread_wait", { threadId: "other", runId: "r", timeoutMs: 1 });
  await refused("t3_thread_interrupt", { threadId: "chat" });
  for (const via of [transport(), transport("grant"), transport("grant", () => undefined), transport(undefined, () => "chat")]) {
    await refused("t3_thread_send", send, via);
    await refused("t3_queue", steer, via);
  }
  for (const patch of [{ threadId: "other" }, { threadId: "other", beforePosition: 1 }, { beforePosition: "1" }]) {
    await assert.rejects(call("tools/call", { name: "t3_thread_read", arguments: { threadId: "chat", ...activityPage, ...patch } }));
  }
  assert.equal(seen.length, 4);
  await call("tools/call", { name: "t3_thread_read", arguments: { threadId: "chat", ...activityPage, beforePosition: 50 } });
  assert.deepEqual(seen.at(-1), ["t3_thread_read", "Bearer session"]);

  const denied = new T3(localMcp(1234, async () => "session", async () => Response.json({ id: 1, result: {
    isError: true, content: [{ type: "text", text: JSON.stringify({ code: "runtime_mode_escalation_denied" }) }] } }),
  "grant", undefined, () => "chat"));
  await assert.rejects(denied.queueDM("chat", "1", "hi"), ResponseDenied);
});

test("the delivered reply is the last one from that exact run", async () => {
  const read = finalReply(async args => {
    assert.deepEqual(args, ["thread", "show", "chat", "--messages", "50", "--json"]);
    return JSON.stringify({ messages: [{ role: "assistant", runId: "a", text: "working" }, { role: "user", runId: "a", text: "more" },
      { role: "assistant", runId: "a", text: "final" }, { role: "assistant", runId: "b", text: "other" }] });
  });
  assert.equal(await read("chat", "a"), "final");
  assert.equal(await read("chat", "none"), "");
});

test("an immediate question, its mid-work click and the next steer each own their delivery", async t => {
  const { openStore, direct, deliver, policy } = await import("../src/continuity.js");
  const { select } = await import("../src/choices.js");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join((await import("node:os")).tmpdir(), "turn-"));
  const path = join(dir, "test.db");
  const db = openStore(path, config.project, { ...config, bot: "bot" }, policy({}));
  const { host, turns } = setup();
  const coordinator = new Coordinator(path, { ...config, direct: true, turns }, async () => assert.fail());
  db.prepare("INSERT INTO conversation VALUES ('owner','private','space','chat')").run();
  t.after(async () => { await coordinator.close(); db.close(); rmSync(dir, { recursive: true }); });
  const sent: string[] = [];
  const send = async (text: string) => { sent.push(text); };
  const turn = (id: string) => /send_message turn ([\w-]+)/.exec(host.prompts.get("m:" + id)!)![1]!;
  let key = "";
  const drain = () => deliver(db, {
    async send(_, payload) {
      const rows = (payload as { components?: { components: { custom_id: string }[] }[] }).components;
      if (rows) key = rows[0]!.components[0]!.custom_id;
      sent.push(payload.content);
      return { id: "msg", content: payload.content };
    }, async edit() { assert.fail(); },
  });
  const first = coordinator.receive(event("a", "start"), send);
  await until(() => host.prompts.has("m:a"));
  const id = turn("a");
  direct(db, id, "update", "Working");
  direct(db, id, "update", "Duplicate");
  direct(db, id, "question", "Continue?", "yes_no");
  await drain();
  assert.deepEqual(sent, ["Working", "Continue?"]);
  const click = { customId: key, guildId: null, channelId: "private", message: { id: "msg", author: { id: "bot" } },
    id: "b", user: { id: "owner", username: "name", bot: false } };
  assert.equal(select(db, { ...click, user: { ...click.user, id: "guest" } }), undefined);
  assert.equal(select(db, { ...click, message: { ...click.message, id: "another" } }), undefined);
  const answer = select(db, click)!;
  assert.equal(select(db, click), undefined);
  const second = coordinator.receive(answer, send);
  await until(() => host.steers.length === 1);
  assert.match(host.prompts.get("m:b")!, /owner.*Yes.*Continue/);
  host.read();
  direct(db, turn("b"), "follow", "Continuing");
  await drain();
  host.finish("");
  await Promise.all([first, second]);
  assert.equal(direct(db, id, "late", "no"), undefined);
  assert.deepEqual(sent, ["Working", "Continue?", "Continuing"]);
  const next = coordinator.receive(event("c", "more"), send);
  await until(() => host.prompts.has("m:c"));
  direct(db, turn("c"), "one", "One");
  await drain();
  const last = coordinator.receive(event("d", "and two"), send);
  await until(() => host.steers.length === 2);
  host.read();
  host.finish("Two");
  await Promise.all([next, last]);
  assert.deepEqual(sent.slice(-2), ["One", "Two"]);
});
