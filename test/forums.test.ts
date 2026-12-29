import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { localMcp } from "../src/host.js";
import { Forums } from "../src/forums.js";
import { ForumDiscord, privateForum, type Incoming, type Post } from "../src/forum-discord.js";
import { formatReply, progress, split, type Part } from "../src/forum-format.js";
import { sentFiles, type Conversation, type Item, type Run } from "../src/forum-source.js";
import { type Row, visible } from "../src/routing.js";
import { Bridge } from "../src/bridge.js";
import { Panels } from "../src/panel.js";
import { Inbox, Machine, owner, ticket } from "../src/simulation.js";

const target = { guildId: "100000000000001", ownerId: owner.userId, botId: "100000000000003" };
const route = { channelId: "100000000000004", webhookId: "100000000000005", forum: true };
const manifest = { ...target, routes: { example: route }, identities: { codex: "Helper" } };
const host = { alias: "desk", environmentId: "remote", questionChannels: ["example"], projects: { p: "example" } };
const row: Row = { thread: ticket.threadId, project: "p", run: "one", status: "completed", waiting: false,
  title: "Fix uploads", created: 1, updated: 2, personal: true, hidden: false, delegated: false,
  provider: "codex", model: "model" };
const post = "100000000000006";
const now = new Date().toISOString();
const item = (position: number, text: string, user = false): Item => ({
  itemId: "item" + position, messageId: "message" + position, runId: "one", position, updatedAt: now, text,
  type: user ? "user_message" : "assistant_message", createdBy: user ? "user" : "agent",
  creationSource: user ? "web" : "provider", status: "completed",
});

function fixture(path = ":memory:") {
  const posts = new Map<string, Post>();
  const incoming: Incoming[] = [];
  const sent: { part: Part; who: string; message?: string }[] = [];
  const calls: string[] = [];
  const items = [item(0, "no history")];
  const run: Run = { runId: "one", status: "running", requestedAt: now };
  let starts = 0, lost = false;
  const api: Conversation = {
    async read(after) {
      return { thread: { threadId: row.thread, projectId: row.project }, recentRuns: [run], hasMore: false,
        items: after === undefined ? items.slice(-1) : items.filter(i => i.position > after) };
    },
    async send(id, text, files) {
      calls.push(id + "/" + text + "/" + files.length);
      if (lost) throw new Error("lost");
      return { messageId: "in", runId: "one" };
    },
    async upload() { return { id: "file", name: "note.txt", sizeBytes: 1, type: "file", mimeType: "text/plain" }; },
    files: () => [],
  };
  const board: Pick<ForumDiscord, "active" | "target" | "manifest" | "check" | "history" | "start" | "update" | "write"> = {
    target, manifest, async active() { return posts; },
    async check() { return route.channelId; },
    async history(_, after) { return incoming.filter(i => i.id > after); },
    async start(_, name, url) {
      assert.match(url, /remote\/thread-1/);
      starts++;
      posts.set(post, { id: post, name, type: 11, parent_id: route.channelId, guild_id: target.guildId,
        thread_metadata: { archived: false, locked: false } });
      return post;
    },
    async update(_, id, title, archived) {
      posts.get(id)!.name = title;
      posts.get(id)!.thread_metadata.archived = archived;
    },
    async write(_, who, part, dest) {
      const message = "message" in dest ? dest.message : undefined;
      sent.push({ who, part, message });
      return message || String(sent.length);
    },
  };
  const open = () => new Forums(path, board, host, { all: true, tokenFile: "unused" }, () => api);
  return { board, posts, sent, incoming, calls, items, run, api, open, count: () => starts, lose: (v: boolean) => { lost = v; } };
}

test("no history, one post, one progress edit, final separately, restart, rename and archive", async t => {
  const dir = mkdtempSync(join(tmpdir(), "forum-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = fixture(join(dir, "forum.sqlite"));
  let forums = f.open();
  await forums.sync([row]);
  assert.equal(f.sent.length, 0);
  f.items.push(item(1, "Owner text", true), { ...item(2, "private"), type: "reasoning" },
    { ...item(3, "private"), senderThreadId: "other" }, item(4, "Checking the parser"));
  await forums.sync([{ ...row, status: "running" }]);
  assert.deepEqual(f.sent.map(m => m.who), ["owner", "codex"]);
  forums.close();
  forums = f.open();
  f.items.push(item(5, "Fixed it"));
  f.run.status = "completed";
  f.run.completedAt = new Date(Date.parse(now) + 52000).toISOString();
  const renamed = { ...row, title: "New name", updated: 4 };
  await forums.sync([renamed]);
  await forums.sync([renamed]);
  assert.equal(f.count(), 1);
  assert.equal(f.posts.get(post)!.name, "New name");
  assert.equal(f.sent[2]?.message, "2");
  assert.match(JSON.stringify(f.sent[2]), /Continued for 52s/);
  assert.doesNotMatch(JSON.stringify(f.sent[2]), /Fixed it/);
  assert.match(JSON.stringify(f.sent[3]), /Fixed it/);
  assert.doesNotMatch(JSON.stringify(f.sent), /private|no history/);
  assert.equal(f.sent.length, 4);
  await forums.sync([]);
  assert.equal(f.posts.get(post)!.thread_metadata.archived, true);
  await forums.sync([renamed]);
  assert.equal(f.posts.get(post)!.thread_metadata.archived, false);
  forums.close();
});

test("owner only, ordered idempotent retries, attachments and no echo", async () => {
  const f = fixture(), forums = f.open();
  await forums.sync([row]);
  const msg = { type: 0, channel_id: post, author: { id: owner.userId }, content: "hello" };
  f.incoming.push({ ...msg, id: "100000000000007", webhook_id: "other" },
    { ...msg, id: "100000000000008", author: { id: "guest" } },
    { ...msg, id: "100000000000009", attachments: [{ filename: "note.txt", size: 1, id: "file", url: "" }] },
    { ...msg, id: "100000000000010", content: "second" });
  f.lose(true);
  await assert.rejects(forums.sync([row]));
  f.lose(false);
  await forums.sync([row]);
  await forums.sync([row]);
  assert.deepEqual(f.calls, ["discord-100000000000009/hello/1", "discord-100000000000009/hello/1",
    "discord-100000000000010/second/0"]);
  f.items.push({ ...item(1, "hello", true), createdBy: "agent", creationSource: "mcp", messageId: "in" },
    item(2, "answer"));
  f.run.status = "completed";
  await forums.sync([{ ...row, updated: 5 }]);
  assert.equal(f.sent.length, 1);
  assert.match(JSON.stringify(f.sent), /answer/);
  forums.close();
});

test("a later scan leaves the prior Discord-initiated progress disclosure intact", async () => {
  const f = fixture(), forums = f.open();
  await forums.sync([row]);
  f.incoming.push({ id: "100000000000007", type: 0, channel_id: post, author: { id: owner.userId }, content: "hello" });
  f.items.push({ ...item(1, "hello", true), createdBy: "agent", creationSource: "mcp" },
    item(2, "Checking uploads"), item(3, "Done"));
  f.run.status = "completed";
  f.run.completedAt = now;
  await forums.sync([{ ...row, updated: 5 }]);
  await forums.sync([{ ...row, updated: 6 }]);
  assert.equal(f.sent.length, 2);
  assert.match(JSON.stringify(f.sent[0]), /Checking uploads/);
  forums.close();
});

test("two open forum questions stay bound to their receipts, never fall through to chat", async () => {
  const f = fixture(), forums = f.open();
  await forums.sync([row]);
  const machine = new Machine(), inbox = new Inbox();
  const messages: { id: string; custom: string }[] = [];
  const panels = new Panels({
    get: async () => assert.fail(), patch: async () => ({}),
    post: async (_url, opts) => {
      const body = JSON.stringify(opts?.body);
      assert.doesNotMatch(body, /Discuss/);
      const id = "90000000000000" + messages.length;
      messages.push({ id, custom: body.match(/sq:([a-f0-9]+):/)![1]! });
      return { id, channel_id: post, author: { id: target.botId } };
    },
  }, target, manifest, host, machine.t3, undefined, forums);
  const bridge = new Bridge(":memory:", owner, inbox, new Map([[host.alias, {
    routed: true, t3: machine.t3, shareQuestions: true, panels,
  }]]));
  const second = { ...ticket, requestId: "next" };
  machine.ask(); machine.ask(second);
  await bridge.reconcile(host.alias, [ticket, second]);
  assert.equal(messages.length, 2);
  assert.equal(inbox.messages.size, 0);
  const action = { channel: post, action: "pick-1", nonce: messages[1]!.custom, message: messages[1]!.id };
  assert.equal(await bridge.interact({ ...action, nonce: messages[0]!.custom }), "ignored");
  assert.equal(await bridge.interact(action), "accepted");
  assert.equal(await bridge.interact(action), "ignored");
  assert.equal(await bridge.forumReply(post, { type: 19, channel_id: post, author: { id: owner.userId },
    content: "1", message_reference: { message_id: messages[0]!.id } }), true);
  assert.deepEqual(machine.answers, [{ format: "JSON" }, { format: "CSV" }]);
  await bridge.close();
  forums.close();
});

test("recover a lost webhook response after inbound polling passes its marker", async () => {
  const f = fixture(), forums = f.open();
  await forums.sync([row]);
  f.items.push(item(1, "Owner", true), item(2, "Answer"));
  f.run.status = "completed";
  const updated = { ...row, updated: row.updated + 1 };
  const write = f.board.write;
  f.board.write = async (name, who, part, dest) => {
    if (!("marker" in dest)) assert.fail();
    f.incoming.push({ id: "100000000000008", webhook_id: route.webhookId, channel_id: post,
      author: { id: "webhook", bot: true }, type: 0, content: "", components: [{ id: dest.marker }] });
    f.board.write = write;
    throw new Error("lost response");
  };
  await assert.rejects(forums.sync([updated]));
  await forums.sync([updated]);
  assert.deepEqual(f.sent.map(s => s.message), ["100000000000008", undefined]);
  forums.close();
});

test("forum grant refuses other threads, environments, tool activity and steering", async () => {
  let requests = 0;
  const call = localMcp(8080, async () => assert.fail(), async (_, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer dedicated");
    requests++;
    return Response.json({ id: 1, result: { structuredContent: {} } });
  }, undefined, undefined, undefined, { thread: row.thread, environment: host.environmentId, token: "dedicated" });
  const send = (args: object, name = "t3_thread_send") => call("tools/call", { name,
    arguments: { threadId: row.thread, environmentId: host.environmentId, ...args } });
  await assert.rejects(send({ mode: "steer" }));
  await assert.rejects(send({ mode: "queue", threadId: "other" }));
  await assert.rejects(send({ mode: "queue", environmentId: "other" }));
  await assert.rejects(send({ view: "activity" }, "t3_thread_read"));
  await assert.rejects(send({ action: "respond" }, "t3_pending_request"));
  await send({ mode: "queue", message: "go", clientRequestId: "discord-1" });
  assert.equal(requests, 1);
});

test("private forum accepts only the bot's managed role, rejects drift", async () => {
  const guild = { id: target.guildId, owner_id: target.ownerId,
    roles: [{ id: "role", managed: true, tags: { bot_id: target.botId } }] };
  const ch = { id: route.channelId, guild_id: target.guildId, name: "example", type: 15, parent_id: "parent",
    permission_overwrites: [{ id: target.guildId, type: 0, allow: "0", deny: "1024" },
      { id: "role", type: 0, allow: "1024", deny: "0" }, { id: target.botId, type: 1, allow: "1024", deny: "0" }] };
  const api = { get: async (url: string) => url.startsWith("/guilds") ? guild : ch };
  await privateForum(api, target, ch.id, ch.name);
  guild.roles[0]!.tags.bot_id = "foreign";
  await assert.rejects(privateForum(api, target, ch.id, ch.name));
  guild.owner_id = "foreign";
  await assert.rejects(privateForum(api, target, ch.id, ch.name));
});

test("visibility and formatting exclude noise, redact credentials and preserve code fences", () => {
  for (const patch of [{ delegated: true }, { hidden: true }, { personal: false }, { title: "Code review" },
    { title: "Provider benchmark" }, { title: "Temporary smoke test" }]) assert.equal(visible(host, { ...row, ...patch }), false);
  const long = split("```js\n" + "const value = '😀';\n".repeat(500) + "```");
  assert.ok(long.length > 1 && long.every(p => p.length <= 4000 && p.startsWith("```js") && p.endsWith("```")));
  assert.doesNotMatch(JSON.stringify(formatReply("password=fixture")), /fixture/);
  assert.match(JSON.stringify(progress(["Done"], 1000, 53000)), /"type":24/);
});

test("compact tables stay inline and tall tables keep the original Markdown", () => {
  const compact = "| ID | Value |\n| --- | --- |\n| 1 | two |";
  assert.deepEqual(formatReply(compact), [{ components: [{ type: 10, content: "```\nID  Value\n1   two\n```" }] }]);
  const tall = compact + "\n| 2 | café |".repeat(8);
  assert.deepEqual(formatReply(tall), [
    { files: [{ name: "table-1.md", contentType: "text/markdown", data: Buffer.from(tall) }] },
  ]);
});

test("wide tables send one Markdown file each and preserve the original image attachment", async t => {
  const f = fixture(), forums = f.open();
  t.after(() => forums.close());
  await forums.sync([row]);
  const wide = "| Field | Example |\n| --- | --- |\n| Export | A long **Markdown** description with an escaped \\| pipe. |";
  const image = { name: "chart.png", contentType: "image/png", data: Buffer.from([137, 80, 78, 71]) };
  f.api.files = i => i.position === 2 ? [image] : [];
  f.items.push(item(1, "Show results", true), item(2, wide + "\nNext\n" + wide));
  f.run.status = "completed";
  await forums.sync([{ ...row, updated: 5 }]);
  assert.deepEqual(f.sent.filter(m => m.who === "codex").map(m => m.part), [
    { files: [{ name: "table-1.md", contentType: "text/markdown", data: Buffer.from(wide) }] },
    { components: [{ type: 10, content: "Next" }] },
    { files: [{ name: "table-2.md", contentType: "text/markdown", data: Buffer.from(wide) }] },
    { files: [image] },
  ]);
});

test("outgoing native files must belong to the exact environment, thread, message and run", t => {
  const dir = mkdtempSync(join(tmpdir(), "source-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "environment-id"), "source");
  mkdirSync(join(dir, "attachments"));
  writeFileSync(join(dir, "attachments", "blob.txt"), "test");
  const db = new DatabaseSync(join(dir, "statev2.sqlite"));
  db.exec("CREATE TABLE orchestration_v2_projection_messages(thread_id,message_id,run_id,streaming,payload_json)");
  db.prepare("INSERT INTO orchestration_v2_projection_messages VALUES('thread','message1','one',0,?)")
    .run(JSON.stringify({ attachments: [{ id: "blob", name: "test.txt", sizeBytes: 4, mimeType: "text/plain" }] }));
  db.close();
  assert.throws(() => sentFiles(dir, "other", "thread", item(1, "")));
  assert.deepEqual(sentFiles(dir, "source", "other", item(1, "")), []);
  assert.equal(sentFiles(dir, "source", "thread", item(1, ""))[0]?.data.toString(), "test");
});
