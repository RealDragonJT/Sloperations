import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { openStore, policy } from "../src/continuity.js";
import { queuePost } from "../src/guild.js";

type Entry = { kind: string; intents: number; args: string[] & Record<string, string>; input: string; token: string;
  method: string; path: string; body: { content: string; message_reference?: { message_id: string } } };

// Runs the real entry point in its own process. See startup-mocks.ts.
async function run(t: TestContext, extra: NodeJS.ProcessEnv, prepare = (_file: string) => {}) {
  const dir = mkdtempSync(join(tmpdir(), "startup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ["discord", "grant"]) writeFileSync(join(dir, name), "synthetic-" + name);
  const db = new DatabaseSync(join(dir, "conversation.sqlite"));
  db.exec("CREATE TABLE conversation (owner TEXT, channel TEXT, project TEXT, thread TEXT, PRIMARY KEY(owner, channel, project))");
  db.prepare("INSERT INTO conversation VALUES (?,?,?,?)").run("930000000000000001", "950000000000000001", "test", "chat");
  db.close();
  const file = join(dir, "conversation.sqlite");
  prepare(file);
  const child = spawn(process.execPath, ["--import", new URL("./startup-mocks.js", import.meta.url).href, fileURLToPath(new URL("../src/live.js", import.meta.url))], { env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    STATE_DIRECTORY: dir, DISCORD_TOKEN_FILE: join(dir, "discord"), T3_ANSWER_TOKEN_FILE: join(dir, "grant"),
    DISCORD_OWNER_ID: "930000000000000001", DISCORD_BOT_ID: "920000000000000001", DISCORD_GUILD_ID: "900000000000000001",
    MACHINE_ALIAS: "test", T3_PORT: "4444", T3_PROJECT: "test", T3_PROVIDER: "p", T3_MODEL: "m",
    COORDINATOR_TOOLS: "true", COORDINATOR_STEERING: "true", ...extra,
  } });
  let out = "";
  child.stdout.on("data", d => { out += d; });
  child.stderr.on("data", d => { out += d; });
  const code = await new Promise(resolve => child.once("close", resolve));
  const seen = out.split("\n").filter(l => l.startsWith("@")).map(l => JSON.parse(l.slice(1))) as Entry[];
  return { file, code, out, seen, posts: seen.filter(s => s.kind === "rest"), sends: seen.filter(s => s.kind === "cli" && s.args[1] === "send") };
}
const profile = { userId: "930000000000000001", dmChannelId: "950000000000000001", project: "test", bot: "920000000000000001" };
const removed = [["/applications/920000000000000001/guilds/1/commands", []]];
const dms = "/channels/950000000000000001/messages";

test("the real bridge starts with server chat, keeps DMs separate and stops cleanly", { timeout: 40000 }, async t => {
  const { code, out, seen, posts, sends } = await run(t, { COORDINATOR_GUILDS: "true" });
  assert.equal(code, 0, out);
  assert.equal(seen[0]!.intents, 1 | 1 << 9 | 1 << 12 | 1 << 15);
  assert.deepEqual(posts.map(p => [p.path, p.body.content]), [
    [dms, "Server chat is on for that server."],
    ["/channels/910000000000000001/messages", "Public reply"],
    [dms, posts[2]!.body.content],
    [dms, "PRIVATE answer"],
    [dms, "Server chat is off for that server."],
    [dms, "PRIVATE answer"],
  ]);
  assert.equal(sends.length, 1);
  assert.match(sends[0]!.input, /PUBLIC hello/);
  assert.doesNotMatch(sends[0]!.input, /PRIVATE|before it is on|ungranted ping|after it is off/);
  assert.match(seen.find(s => s.kind === "answer")!.body.content, /can now wake/);
  assert.deepEqual(seen.filter(s => s.kind === "commands").map(s => [s.path, (s.body as unknown as object[]).length]),
    [1, 0].map(n => ["/applications/920000000000000001/guilds/900000000000000002/commands", n]));
  // The steering grant carries the owner's decision and DM, and no server chat.
  const grants = seen.filter(s => s.kind === "grant");
  assert.equal(grants.length, 2);
  assert.equal(grants[0]!.token, "Bearer synthetic-grant");
  assert.match(posts[2]!.body.content, /Do the thing/);
  assert.match(grants[0]!.args.message!, /^\[Owner decision[^]*pressed Approve[^]*Do the thing/);
  assert.equal(seen.filter(s => s.kind === "update" && s.body.content.includes("Approved")).length, 2);
  assert.match(grants[1]!.args.message!, /PRIVATE hi/);
  assert.doesNotMatch(out, /failed|Cannot|Error|unhandled/i);
});

test("without the setting the real bridge ignores servers and requests no extra intents", { timeout: 40000 }, async t => {
  const { code, out, seen, posts, sends } = await run(t, {}, path => {
    const db = openStore(path, "test", profile, policy({ COORDINATOR_GUILDS: "true" }));
    db.exec("INSERT INTO guilds VALUES ('1',1)");
    db.close();
  });
  assert.equal(code, 0, out);
  assert.equal(seen[0]!.intents, 1 | 1 << 12);
  assert.deepEqual(posts.map(p => [p.path, p.body.content]), [[dms, "PRIVATE answer"]]);
  assert.equal(sends.length, 0);
  assert.deepEqual(seen.filter(s => s.kind === "commands").map(s => [s.path, s.body]), removed, "old commands are removed");
});

test("server chat refuses to start without its required settings", { timeout: 40000 }, async t => {
  const { code, seen } = await run(t, { COORDINATOR_GUILDS: "true", COORDINATOR_TOOLS: "false" });
  assert.equal(code, 1);
  assert.equal(seen.length, 0);
});

test("restarting without coordinator tools also withdraws server chat", { timeout: 40000 }, async t => {
  const message = "940000000000000001";
  const { code, out, file, seen } = await run(t, { COORDINATOR_TOOLS: "false" }, path => {
    const db = openStore(path, "test", profile, policy({ COORDINATOR_GUILDS: "true" }));
    db.exec(`INSERT INTO guilds VALUES ('1',1); INSERT INTO guild_messages VALUES ('${message}','1','1',1)`);
    assert.equal(queuePost(db, message, "reply", "unsent").status, "queued");
    db.close();
  });
  assert.equal(code, 0, out);
  assert.deepEqual(seen.filter(s => s.kind === "commands").map(s => [s.path, s.body]), removed);
  const db = new DatabaseSync(file);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM guild_outbox").get()!.n, 0);
  assert.equal(queuePost(db, message, "react", "👍").status, "refused");
  db.close();
});

test("without server chat the bridge still ends a server turn left behind", { timeout: 40000 }, async t => {
  const { code, out, file } = await run(t, {}, path => {
    const db = openStore(path, "test", { userId: "930000000000000001", dmChannelId: "950000000000000001", project: "test",
      bot: "920000000000000001" }, policy({ COORDINATOR_GUILDS: "true" }));
    db.exec("INSERT INTO guild_turn VALUES (1,'1','1',0,'gone')");
    db.close();
  });
  assert.equal(code, 0, out);
  const db = new DatabaseSync(file);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM guild_turn").get()!.n, 0);
  db.close();
});
