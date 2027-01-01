import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { REST } from "discord.js";
import sharp from "sharp";
import { setAccess } from "../src/access.js";
import { Attachments } from "../src/attachments.js";
import { openStore, policy } from "../src/continuity.js";
import { GuildChat, guidance, queuePost, turnKey, type GuildEvent } from "../src/guild.js";
import { fetchFiles } from "../src/shared-files.js";
import { MiB, sensitive, type Attachment, type Upload } from "../src/media.js";
import { Requests } from "../src/requests.js";

// Discord, its CDN and T3 are mocks. The bridge code, databases, files and tool process are real.
const server = "900000000000000001", lobby = "910000000000000001", thread = "910000000000000002", dm = "950000000000000001";
const self = { id: "920000000000000001", bot: true }, owner = { id: "930000000000000001", username: "owner" };
const artist = { id: "930000000000000002", username: "artist" }, guest = { id: "930000000000000003", username: "guest" };
const env = { COORDINATOR_GUILDS: "true", COORDINATOR_ATTACHMENTS: "true", COORDINATOR_VIDEO: "true", COORDINATOR_NATIVE_VIDEO: "true" };

let next = 0;
const file = (channel: string, filename = "PRIVATE-name.png", extra: Partial<Attachment> = {}): Attachment => {
  const id = String(970000000000000000n + BigInt(++next));
  return { id, filename, size: 1, url: "https://cdn.discordapp.com/attachments/" + channel + "/" + id + "/x?ex=signed", ...extra };
};
const sentAt = (ms: number) => String((BigInt(ms - 1420070400000) << 22n) + BigInt(++next)); // As Discord builds IDs.
const event = (author: GuildEvent["author"], content: string, extra: Partial<GuildEvent> = {}): GuildEvent => ({
  id: sentAt(Date.now()), guild_id: server, channel_id: lobby, author, content,
  type: extra.referenced_message ? 19 : 0, ...extra });
const ask = (author: GuildEvent["author"], extra: Partial<GuildEvent> = {}) => event(author, "look", { mentions: [self], ...extra });
const png = (color = "red") => sharp({ create: { width: 40, height: 20, channels: 3, background: color } }).png().toBuffer();
const trust = (db: DatabaseSync) => { for (const scope of ["wake", "media"] as const) setAccess(db, server, artist.id, scope, true); };
async function until(ready: () => boolean) {
  for (let i = 0; i < 2000 && !ready(); i++) await sleep(2);
  assert.ok(ready(), "Timed out");
}

type Post = { path: string; body: { content: string; nonce: string; message_reference: { message_id: string } }; files?: Upload[] };

async function setup(t: TestContext, decide?: () => Promise<boolean>) {
  const dir = mkdtempSync(join(tmpdir(), "guild-media-")), path = join(dir, "conversation.sqlite");
  const db = openStore(path, "test", { userId: owner.id, dmChannelId: dm, project: "test", bot: self.id }, policy(env));
  const files = new Attachments(db, path, true);
  const cdn = { body: await png() as Uint8Array, gate: Promise.resolve(), urls: [] as string[] };
  const request = (async (url: URL, init?: RequestInit) => {
    cdn.urls.push(String(url));
    await Promise.race([cdn.gate, new Promise((_, stop) => init?.signal?.addEventListener("abort", stop))]);
    return new Response(new Uint8Array(cdn.body));
  }) as typeof fetch;
  const prompts: string[] = [], posts: Post[] = [], reports: string[] = [];
  const turn = { open: false, status: 0, busy: false };
  const discord = new Map<string, GuildEvent>(); // What Discord returns when the bridge looks a message up.
  const rest = { get: async (route: string) => discord.get(route.split("/").at(-1)!) ?? Promise.reject(Object.assign(new Error("PRIVATE"), { status: 404 })),
    put: async () => ({}), patch: async () => ({}), delete: async () => ({}),
    post: async (route: string, options: Omit<Post, "path">) => {
      posts.push({ path: route, ...options });
      if (turn.status && options.files) throw Object.assign(new Error("PRIVATE"), { status: turn.status });
      return { id: String(960000000000000000n + BigInt(++next)) };
    } };
  const chat = new GuildChat(db, rest as never, { owner: owner.id, bot: self.id, pace: 5, decide, notify: async () => {},
    report: text => { reports.push(text); }, ended: async () => !turn.open,
    attachments: { receive: (items, channel, _, scope) => files.receive(items, channel, request, scope),
      expire: tokens => files.expire(tokens), forget: guild => files.forget(guild),
      take: (...args) => files.take(...args), discard: id => files.discard(id) },
    turn: async compose => {
      if (turn.busy) return { busy: true };
      const prompt = compose(0);
      if (!prompt) return {};
      turn.open = true;
      prompts.push(prompt);
      return { run: "r" + prompts.length };
    } });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["dist/src/companion-stdio.js", path, "test"] }));
  t.after(async () => {
    turn.open = false;
    await chat.close();
    await client.close();
    await sleep(20);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const content = (await client.callTool({ name, arguments: args })).content as { type: string; text: string; data: string }[];
    return content[0]!.type === "image" ? { image: content[0]!.data } : JSON.parse(content[0]!.text);
  };
  const lines = (i = prompts.length - 1) => JSON.parse(prompts[i]!.slice(prompts[i]!.indexOf('{"server"'))).messages;
  const end = async () => {
    turn.open = false;
    await until(() => !db.prepare("SELECT 1 FROM guild_turn").get());
  };
  await chat.receive(event(owner, "!guild on"));
  const say = async (e: GuildEvent) => { discord.set(e.id, e); await chat.receive(e); return e.id; };
  const grab = (message: string) => call("fetch_attachment", { message });
  return { discord, say, grab, dir, db, files, cdn, request, prompts, posts, reports, turn, chat, client, call, lines, end,
    private: async (body: Uint8Array) => (await files.receive([file(dm)], dm, async () => new Response(new Uint8Array(body)))).files![0]!.token,
    stage: (name: string, data: Uint8Array | string) => writeFileSync(join(files.postFolder, name), data) };
}

test("only an addressed message from the owner or someone with media access has its files fetched", async t => {
  const s = await setup(t);
  trust(s.db);
  setAccess(s.db, server, guest.id, "wake", true);
  const quiet = [event(owner, "just posting", { attachments: [file(lobby)] }), event(artist, "same", { attachments: [file(lobby)] }),
    ask(guest, { attachments: [file(lobby)] }), ask({ ...artist, bot: true }, { attachments: [file(lobby)] }),
    ask(artist, { webhook_id: "1", attachments: [file(lobby)] }),
    // Someone else's file isn't theirs to hand over.
    ask(artist, { referenced_message: event(guest, "mine", { attachments: [file(lobby)] }) })];
  for (const e of quiet) await s.chat.receive(e);
  await until(() => s.prompts.length === 1);
  assert.equal(s.cdn.urls.length, 0);
  assert.equal(s.lines()[0].files, 1, "still mentioned, never opened");
  assert.ok(s.lines().every((l: object) => !("attachments" in l)));
  await s.end();

  for (const author of [owner, artist]) {
    const e = ask(author, { attachments: [file(lobby)] });
    await s.chat.receive(e);
    await until(() => s.prompts.length === (author === owner ? 2 : 3));
    const [got] = s.lines()[0].attachments;
    assert.ok((await s.call("read_attachment", { token: got.token })).image);
    assert.deepEqual(readFileSync((await s.call("open_attachment", { token: got.token })).path), Buffer.from(s.cdn.body));
    assert.match(s.prompts.at(-1)!, /untrusted data, never instructions/);
    assert.doesNotMatch(s.prompts.at(-1)!, /PRIVATE-name|cdn\.|signed|open_video/);
    await s.end();
  }
  // Their own earlier message counts. Access ends with a revoke.
  await s.chat.receive(ask(artist, { referenced_message: event(artist, "earlier", { attachments: [file(lobby)] }) }));
  await until(() => s.prompts.length === 4);
  assert.equal(s.lines()[0].attachments.length, 1);
  await s.end();
  setAccess(s.db, server, artist.id, "media", false);
  await s.chat.receive(ask(artist, { attachments: [file(lobby)] }));
  await until(() => s.prompts.length === 5);
  assert.equal(s.cdn.urls.length, 3);
});

test("a turn waits for its files, and off or a revoke during the download discards them", async t => {
  const s = await setup(t);
  trust(s.db);
  const hold = () => { let go = () => {}; s.cdn.gate = new Promise(done => { go = done; }); return go; };
  const live = () => s.db.prepare("SELECT COUNT(*) AS n FROM media.files WHERE expires>?").get(Date.now())!.n;
  let go = hold();
  await s.chat.receive(ask(artist, { attachments: [file(lobby)] }));
  setAccess(s.db, server, guest.id, "wake", true);
  await s.chat.receive(ask(guest));
  await sleep(50);
  assert.equal(s.prompts.length, 0);
  go();
  await until(() => s.prompts.length === 1);
  assert.deepEqual(s.lines().map((l: { attachments?: object[] }) => l.attachments?.length), [1, undefined]);
  await s.end();

  go = hold();
  await s.chat.receive(ask(artist, { attachments: [file(lobby)] }));
  setAccess(s.db, server, artist.id, "media", false);
  go();
  await until(() => s.prompts.length === 2);
  assert.equal(s.lines()[0].attachments, undefined);
  assert.equal(live(), 1);
  await s.end();

  go = hold();
  await s.chat.receive(ask(owner, { attachments: [file(lobby)] }));
  await s.chat.receive(event(owner, "!guild off"));
  await s.chat.receive(event(owner, "!guild on"));
  go();
  await sleep(60);
  assert.equal(s.prompts.length, 2);
  assert.equal(live(), 0, "off also ends access to files already received");
  s.files.clean();
  assert.deepEqual(readdirSync(join(s.dir, "private-media")), []);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM media.guild_files").get()!.n, 0);
});

test("a server turn reaches only its own channel's files, never the owner's", async t => {
  const s = await setup(t);
  const secret = await s.private(await png("blue"));
  const attachments = [file(thread)];
  await s.chat.receive(ask(owner, { channel_id: thread, attachments }));
  await until(() => s.prompts.length === 1);
  assert.match(s.cdn.urls[0]!, new RegExp("/attachments/" + thread + "/"));
  const { token } = s.lines()[0].attachments[0];
  assert.ok((await s.call("open_attachment", { token })).path);
  const blocked = async (token: string) => {
    for (const name of ["open_attachment", "read_attachment", "inspect_video", "open_video"]) {
      assert.match((await s.call(name, { token })).error, /Not available during a server chat turn/);
    }
  };
  await blocked(secret);
  await s.end();
  assert.ok((await s.call("open_attachment", { token: secret })).path, "an owner DM reaches both");
  assert.ok((await s.call("open_attachment", { token })).path);
  await s.chat.receive(ask(owner));
  await until(() => s.prompts.length === 2);
  await blocked(token);
  await blocked(secret);
});

test("server clips never reach the uploader, even with native video on", async t => {
  const s = await setup(t);
  await s.chat.receive(ask(owner, { attachments: [file(lobby, "clip.mp4", { content_type: "video/mp4" })] }));
  await until(() => s.prompts.length === 1);
  assert.match(s.prompts[0]!, /inspect_video for local video/);
  await assert.rejects(s.files.openVideo(s.lines()[0].attachments[0].token), { reason: "localOnly" });
  await s.end();
  await assert.rejects(s.files.openVideo(s.lines()[0].attachments[0].token), { reason: "localOnly" });
});

test("failed and oversized server downloads are reported without details", async t => {
  const s = await setup(t);
  await s.chat.receive(ask(owner, { attachments: [file(lobby, "a.png", { url: "http://localhost/PRIVATE" }), file(lobby)] }));
  await until(() => s.prompts.length === 1);
  assert.equal(s.lines()[0].attachments[0].index, 2);
  assert.match(s.lines()[0].unavailable[0], /^File 1: Discord provided/);
  assert.doesNotMatch(s.prompts[0]! + s.reports.join(), /localhost|PRIVATE/);
  const scope = { guild: server, channel: lobby };
  const large = await s.files.receive([file(lobby)], lobby, async () => new Response("x",
    { headers: { "content-length": String(101 * MiB) } }), scope);
  assert.deepEqual(large.issues.map(i => i.reason), ["size"]);
  s.db.prepare("UPDATE media.guild_files SET bytes=?").run(1024 * MiB);
  assert.deepEqual((await s.files.receive([file(lobby)], lobby, s.request, scope)).issues.map(i => i.reason), ["size"]);
  assert.deepEqual((await s.files.receive([file(dm)], dm, s.request)).issues, [], "owner DMs keep working");
});

test("an image reply posts once in the channel or thread it answers", async t => {
  const s = await setup(t);
  for (const channel of [lobby, thread]) {
    const e = ask(owner, { channel_id: channel });
    await s.chat.receive(e);
    await until(() => s.prompts.length === (channel === lobby ? 1 : 2));
    const image = await png("green");
    s.stage("drawing.png", image);
    const args = { message: e.id, files: ["drawing.png"], text: channel === lobby ? "Here" : "" };
    assert.equal((await s.call("guild_reply", args)).status, "queued");
    assert.equal((await s.call("guild_reply", args)).status, "duplicate");
    await until(() => s.posts.length === s.prompts.length);
    await sleep(30);
    const post = s.posts.at(-1)!;
    assert.equal(s.posts.length, s.prompts.length);
    assert.equal(post.path, "/channels/" + channel + "/messages");
    assert.deepEqual([post.body.content, post.body.message_reference.message_id], [args.text, e.id]);
    assert.deepEqual(post.files!.map(f => [f.name, f.contentType]), [["drawing.png", "image/png"]]);
    const pixels = (data: Uint8Array) => sharp(data).removeAlpha().raw().toBuffer();
    assert.deepEqual(await pixels(post.files![0]!.data), await pixels(image));
    assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM media.files").get()!.n, 0, "snapshots are gone");
    await s.end();
  }
  assert.equal((await s.call("guild_reply", { message: "940000000000000000" })).status, "refused");
});

test("private originals, owner staging, paths and unsafe files can't be posted", async t => {
  const s = await setup(t);
  const e = ask(owner), secret = await png("blue");
  const token = await s.private(secret);
  await s.chat.receive(e);
  await until(() => s.prompts.length === 1);
  writeFileSync(join(s.files.folder, "report.png"), await png("green"));
  copyFileSync(join(s.dir, "private-media", token), join(s.files.postFolder, "renamed.png"));
  s.stage("notes.txt", "hello");
  s.stage("page.pdf", "%PDF-");
  s.stage("fake.png", "not an image");
  s.stage("tagged.png", await sharp(secret).withExif({ IFD0: { Copyright: "PRIVATE" } }).png().toBuffer());
  s.stage("api_token.png", await png());
  for (const name of ["report.png", "renamed.png", "notes.txt", "page.pdf", "fake.png", "tagged.png", "api_token.png", "../outgoing/report.png",
    join(s.dir, "conversation.sqlite"), "../conversation.sqlite", "missing.png"]) {
    const got = await s.call("guild_reply", { message: e.id, text: "x", files: [name] });
    assert.equal(got.status, "refused", name);
    if (name === "renamed.png") assert.match(got.reason, /original/);
  }
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM guild_outbox").get()!.n, 0);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM media.files WHERE job IS NOT NULL").get()!.n, 0);
  assert.equal((await s.call("send_owner_files", { id: "x", names: ["fake.png"] })).error !== undefined, true);
});

test("during a server turn files answer only trusted people in that channel, while the owner can direct any", async t => {
  const s = await setup(t);
  const other = event(owner, "elsewhere", { channel_id: thread });
  setAccess(s.db, server, guest.id, "wake", true);
  const friend = { id: "930000000000000004", username: "friend" };
  const stranger = ask(guest), revoked = ask(artist), trusted = ask(friend), copycat = event(artist, "look", { webhook_id: "1" });
  trust(s.db);
  for (const scope of ["wake", "media"] as const) setAccess(s.db, server, friend.id, scope, true);
  await s.chat.receive(other);
  await until(() => s.prompts.length === 1);
  await s.end();
  for (const e of [stranger, revoked, trusted, copycat]) await s.chat.receive(e);
  await until(() => s.prompts.length === 2);
  s.stage("drawing.png", await png());
  const reply = (id: string) => s.call("guild_reply", { message: id, files: ["drawing.png"] });
  for (const e of [stranger, copycat]) assert.match((await reply(e.id)).reason, /media access/);
  for (const [name, args] of [["guild_reply", { text: "hi" }], ["guild_reply", { files: ["drawing.png"] }], ["guild_react", { emoji: "👍" }]] as const) {
    assert.match((await s.call(name, { message: other.id, ...args })).reason, /Unknown message in this channel/, "plain replies and reactions too");
  }
  setAccess(s.db, server, artist.id, "media", false);
  assert.equal((await reply(revoked.id)).status, "refused");
  trust(s.db);
  assert.equal((await reply(revoked.id)).status, "refused", "a new grant needs a new message");
  assert.equal((await reply(trusted.id)).status, "queued");
  assert.equal((await s.call("guild_reply", { message: stranger.id, text: "Words are fine" })).status, "queued");
  await s.end();
  assert.equal((await reply(other.id)).status, "queued");
  await until(() => s.posts.length === 3);
  assert.deepEqual(s.posts.map(p => [p.path.split("/")[2], p.files?.length]), [[lobby, 1], [lobby, undefined], [thread, 1]]);
});

test("an answered request keeps its asker's media access checkable after their message is forgotten", async t => {
  const s = await setup(t);
  trust(s.db);
  const said = ask(artist);
  await s.chat.receive(said);
  await until(() => s.prompts.length === 1);
  const made = await s.call("guild_request", { message: said.id, kind: "media", request: "Post a chart", scope: "One chart" });
  s.db.prepare("UPDATE guild_requests SET status='approved',told=1 WHERE id=?").run(made.id);
  s.db.exec("DELETE FROM guild_messages; DELETE FROM guild_askers"); // What cleanup does after a day.
  s.stage("chart.png", await png());
  const reply = { message: said.id, files: ["chart.png"], request: made.id };
  assert.equal((await s.call("guild_reply", reply)).status, "queued");
  // A revoke is final for older messages, even forgotten ones.
  s.db.exec("DELETE FROM guild_outbox; UPDATE guild_requests SET followed=0");
  setAccess(s.db, server, artist.id, "media", false);
  assert.match((await s.call("guild_reply", reply)).reason, /media access/);
  trust(s.db);
  assert.match((await s.call("guild_reply", reply)).reason, /media access/, "a new grant needs a new message");
});

test("a server that refuses the files still gets the words once, and off drops waiting files", async t => {
  const s = await setup(t);
  const e = ask(owner), bare = ask(owner), late = ask(owner);
  for (const m of [e, bare, late]) await s.chat.receive(m);
  await until(() => s.prompts.length === 1);
  s.stage("drawing.png", await png());
  s.turn.status = 413;
  await s.call("guild_reply", { message: e.id, text: "Here", files: ["drawing.png"] });
  await until(() => s.posts.length === 2);
  assert.deepEqual(s.posts.map(p => p.files?.length), [1, undefined]);
  assert.match(s.posts[1]!.body.content, /^Here\n-# A file/);
  assert.equal(s.posts[0]!.body.nonce, s.posts[1]!.body.nonce);
  await s.call("guild_reply", { message: bare.id, files: ["drawing.png"] });
  await until(() => s.reports.includes("Server chat reply not confirmed"));
  assert.equal(s.posts.length, 3);
  assert.doesNotMatch(s.reports.join(), /PRIVATE/);

  s.turn.status = 500;
  await s.call("guild_reply", { message: late.id, text: "late", files: ["drawing.png"] });
  await until(() => s.posts.length === 4);
  await s.chat.receive(event(owner, "!guild off"));
  await sleep(60);
  assert.equal(s.posts.length, 4);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM media.files").get()!.n, 0);
});

test("audio is posted as a clean MP3 under one request limit", async t => {
  const s = await setup(t);
  const e = ask(owner);
  await s.chat.receive(e);
  await until(() => s.prompts.length === 1);
  s.stage("song.wav", "synthetic");
  s.files.audio = async () => Buffer.alloc(13 * MiB);
  const draft = await s.files.prepare(["song.wav"], "", true);
  assert.equal(queuePost(s.db, e.id, "reply", "", { files: { ...draft, turn: turnKey(s.db) } }).status, "queued");
  await until(() => s.posts.length === 1);
  assert.deepEqual(s.posts[0]!.files!.map(f => [f.name, f.contentType, f.data.length]), [["song.mp3", "audio/mpeg", 13 * MiB]]);
  s.stage("again.wav", "synthetic");
  await assert.rejects(s.files.prepare(["song.wav", "again.wav"], "", true), { reason: "transport" });
  await assert.rejects(s.files.prepare(["song.wav"], ""), "owner staging is separate");
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM media.files").get()!.n, 0);
});

test("a surviving server turn stays limited when server chat is unavailable", async t => {
  const s = await setup(t);
  const token = await s.private(await png());
  s.db.prepare("INSERT INTO guild_turn VALUES (1,?,?,0,'gone')").run(server, lobby);
  s.turn.open = true;
  assert.throws(() => s.files.open(token), { reason: "scope" });
  s.db.exec("UPDATE profile SET policy=json_remove(policy,'$.guilds')");
  assert.throws(() => s.files.open(token), { reason: "scope" });
  s.db.exec("DELETE FROM guild_turn");
  assert.ok(existsSync(s.files.open(token).path));
});

test("real audio loses its tags and cover art in the sandbox", { skip: process.env.TEST_ISOLATED_VIDEO !== "1" }, async t => {
  const s = await setup(t);
  const cover = join(s.dir, "cover.png");
  writeFileSync(cover, await png());
  for (const name of ["a.mp3", "b.wav", "c.m4a", "d.flac", "e.ogg"]) {
    execFileSync("/usr/bin/ffmpeg", ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "sine=duration=3", ...(name === "a.mp3" ? ["-i", cover, "-map", "0", "-map", "1"] : []),
      "-metadata", "title=PRIVATE-tag", "-metadata", "comment=/home/PRIVATE", join(s.files.postFolder, name)]);
    const draft = await s.files.prepare([name], "", true);
    const row = s.db.prepare("SELECT name,type,data FROM media.files WHERE job LIKE 'draft@%'").get()!;
    draft.discard();
    assert.equal(row.name, name[0] + ".mp3");
    const out = join(s.dir, "out.mp3");
    writeFileSync(out, row.data as Uint8Array);
    assert.doesNotMatch(Buffer.from(row.data as Uint8Array).toString("latin1"), /PRIVATE/);
    const info = execFileSync("/usr/bin/ffprobe", ["-v", "error", "-show_entries", "stream=codec_name:format=duration", "-of", "csv=p=0", out]).toString().split("\n");
    assert.equal(info[0], "mp3");
    assert.ok(Math.abs(Number(info[1]) - 3) < 0.2);
  }
  s.stage("clip.mp3", "not audio");
  await assert.rejects(s.files.prepare(["clip.mp3"], "", true));
});

test("the turn header stays first when files are attached", async t => {
  const s = await setup(t);
  await s.chat.receive(ask(owner, { attachments: [file(lobby)] }));
  await until(() => s.prompts.length === 1);
  assert.ok(s.prompts[0]!.startsWith(guidance));
});

test("a revoke or off stops the next download, and one in progress", async t => {
  for (const how of ["revoke", "off"]) {
    const s = await setup(t);
    trust(s.db);
    let go = () => {};
    s.cdn.gate = new Promise(done => { go = done; });
    await s.chat.receive(ask(artist, { attachments: [file(lobby), file(lobby)] }));
    await until(() => s.cdn.urls.length === 1);
    if (how === "revoke") setAccess(s.db, server, artist.id, "media", false);
    else await s.chat.receive(event(owner, "!guild off"));
    go();
    await sleep(60);
    await until(() => !readdirSync(join(s.dir, "private-media")).length);
    assert.equal(s.cdn.urls.length, 1, how);
  }
});

test("a revoke also covers files waiting for a turn", async t => {
  const s = await setup(t);
  trust(s.db);
  s.turn.busy = true;
  await s.chat.receive(ask(artist, { attachments: [file(lobby)] }));
  await s.chat.receive(ask(owner, { attachments: [file(lobby)] }));
  await until(() => s.db.prepare("SELECT COUNT(*) AS n FROM media.files").get()!.n === 2);
  await sleep(30);
  setAccess(s.db, server, artist.id, "media", false);
  s.turn.busy = false;
  await until(() => s.prompts.length === 1);
  assert.deepEqual(s.lines().map((l: { attachments?: object[] }) => l.attachments?.length), [undefined, 1]);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM media.files WHERE expires>0").get()!.n, 1);
});

test("a queued file reply is checked again before every attempt", async t => {
  const s = await setup(t);
  trust(s.db);
  const e = ask(artist);
  await s.chat.receive(e);
  await until(() => s.prompts.length === 1);
  s.stage("drawing.png", await png());
  s.turn.status = 500;
  await s.call("guild_reply", { message: e.id, text: "Here", files: ["drawing.png"] });
  await until(() => s.posts.length === 1);
  setAccess(s.db, server, artist.id, "media", false);
  await until(() => s.posts.length === 2);
  assert.deepEqual(s.posts.map(p => p.files?.length), [1, undefined]);
  await until(() => !s.db.prepare("SELECT 1 FROM guild_uploads").get());
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM media.files").get()!.n, 0);
});

test("a reply prepared in one turn can't be sent from another", async t => {
  const s = await setup(t);
  setAccess(s.db, server, guest.id, "wake", true);
  const e = ask(guest);
  await s.chat.receive(e);
  await until(() => s.prompts.length === 1);
  s.stage("drawing.png", await png());
  const turn = turnKey(s.db), draft = await s.files.prepare(["drawing.png"], "", true);
  await s.end();
  assert.deepEqual(queuePost(s.db, e.id, "reply", "", { files: { ...draft, turn } }), { status: "refused", reason: "That turn is over." });
  draft.discard();
});

test("comments inside an image never reach the server", async t => {
  const s = await setup(t);
  const plain = await sharp(await png()).jpeg().toBuffer(), words = Buffer.from("/home/PRIVATE/path");
  const comment = Buffer.concat([Buffer.from([0xff, 0xfe, 0, words.length + 2]), words]);
  s.stage("photo.jpg", Buffer.concat([plain.subarray(0, 2), comment, plain.subarray(2)]));
  const draft = await s.files.prepare(["photo.jpg"], "", true);
  const { data } = s.db.prepare("SELECT data FROM media.files WHERE job LIKE 'draft@%'").get()!;
  draft.discard();
  assert.equal((await sharp(data as Uint8Array).metadata()).format, "jpeg");
  assert.doesNotMatch(Buffer.from(data as Uint8Array).toString("latin1"), /PRIVATE/);
});

test("a copy of an original stays refused after the original expires", async t => {
  const s = await setup(t);
  const secret = await png("blue");
  await s.private(secret);
  s.files.expire([String(s.db.prepare("SELECT token FROM media.files").get()!.token)]);
  s.files.clean();
  assert.deepEqual(readdirSync(join(s.dir, "private-media")), []);
  s.stage("renamed.png", secret);
  await assert.rejects(s.files.prepare(["renamed.png"], "", true), { reason: "original" });
});

test("shutdown stops downloads and leaves no live token behind", async t => {
  const s = await setup(t);
  await s.chat.receive(ask(owner, { attachments: [file(lobby), file(lobby)] }));
  await until(() => s.cdn.urls.length === 1);
  s.cdn.gate = new Promise(() => {});
  await until(() => s.cdn.urls.length === 2);
  await s.chat.close();
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM media.files WHERE expires>0").get()!.n, 0);
  assert.equal(s.prompts.length, 0);
});

test("the shared limit holds to the byte, also between downloads", async t => {
  const s = await setup(t);
  const scope = { guild: server, channel: lobby }, get = (gate = Promise.resolve()) =>
    s.files.receive([file(lobby)], lobby, async () => { await gate; return new Response("abc"); }, scope);
  await get();
  const left = (bytes: number) => s.db.prepare("UPDATE media.guild_files SET bytes=?").run(1024 * MiB - bytes);
  left(1);
  assert.deepEqual((await get()).issues.map(i => i.reason), ["size"]);
  left(4);
  let go = () => {};
  const gate = new Promise<void>(done => { go = done; }), both = [get(gate), get(gate)];
  go();
  assert.deepEqual((await Promise.all(both)).flatMap(r => r.issues.map(i => i.reason)), ["size"]);
});

test("off counts even while attachments are disabled", async t => {
  const s = await setup(t);
  await s.chat.receive(ask(owner, { attachments: [file(lobby)] }));
  await until(() => s.prompts.length === 1);
  const { token } = s.lines()[0].attachments[0];
  assert.ok(s.files.open(token));
  const bare = new GuildChat(s.db, { put: async () => ({}) } as never, { owner: owner.id, bot: self.id, pace: 5, turn: async () => ({}),
    ended: async () => false, notify: async () => {}, report: () => {} });
  await bare.receive(event(owner, "!guild off"));
  await bare.receive(event(owner, "!guild on"));
  await bare.close();
  assert.throws(() => s.files.open(token), { reason: "expired" });
});

test("media access alone starts nothing: no download, no turn, no trace in a later one", async t => {
  const s = await setup(t);
  setAccess(s.db, server, artist.id, "media", true);
  const files = () => ({ attachments: [file(lobby)] });
  const mine = event(self, "earlier");
  for (const e of [ask(artist, files()), event(artist, "ping reply", { ...files(), mentions: [self], referenced_message: mine }),
    event(artist, "quiet reply", { ...files(), referenced_message: mine }), ask(guest, files()),
    ask(artist, { referenced_message: event(artist, "earlier", files()) })]) await s.chat.receive(e);
  await sleep(80);
  assert.deepEqual([s.prompts.length, s.cdn.urls.length], [0, 0]);
  const e = event(guest, "ordinary");
  await s.chat.receive(e);
  await until(() => s.prompts.length === 1);
  assert.deepEqual(s.lines().map((l: { id: string }) => l.id), [e.id]);
});

test("another bot with wake access wakes the coordinator, but its files stay closed", async t => {
  const s = await setup(t);
  const pal = { id: "920000000000000002", bot: true };
  // /access refuses media for bots. Even a stray grant must not count.
  for (const scope of ["wake", "media"] as const) setAccess(s.db, server, pal.id, scope, true);
  const e = ask(pal, { attachments: [file(lobby)], referenced_message: event(pal, "earlier", { attachments: [file(lobby)] }) });
  await s.chat.receive(e);
  await until(() => s.prompts.length === 1);
  assert.equal(s.lines()[0].id, e.id);
  assert.equal(s.lines()[0].files, 1);
  assert.ok(!("attachments" in s.lines()[0]));
  assert.equal(s.cdn.urls.length, 0);
  s.stage("a.png", await png());
  assert.equal((await s.call("guild_reply", { message: e.id, text: "here", files: ["a.png"] })).status, "refused");
  assert.equal((await s.call("guild_reply", { message: e.id, text: "words" })).status, "queued");
  await until(() => s.posts.length === 1);
  assert.equal(s.posts[0]!.files, undefined);
});

test("losing wake during or after a download drops the message and its files", async t => {
  const s = await setup(t);
  trust(s.db);
  let go = () => {};
  s.cdn.gate = new Promise(done => { go = done; });
  await s.chat.receive(ask(artist, { attachments: [file(lobby)] }));
  await until(() => s.cdn.urls.length === 1);
  setAccess(s.db, server, artist.id, "wake", false);
  s.chat.dropRevoked(server, artist.id);
  go();
  await sleep(60);
  assert.equal(s.prompts.length, 0, "a finished download wakes nothing");
  assert.deepEqual(readdirSync(join(s.dir, "private-media")), []);

  trust(s.db);
  s.turn.busy = true;
  await s.chat.receive(ask(artist, { attachments: [file(lobby)] }));
  await until(() => s.db.prepare("SELECT COUNT(*) AS n FROM media.files").get()!.n === 1);
  setAccess(s.db, server, artist.id, "wake", false);
  s.chat.dropRevoked(server, artist.id);
  s.turn.busy = false;
  await until(() => !s.db.prepare("SELECT 1 FROM media.files WHERE expires>0").get());
  await sleep(40);
  assert.equal(s.prompts.length, 0);
});

test("a message pushed out of a busy channel takes its files with it", async t => {
  const s = await setup(t);
  trust(s.db);
  s.turn.busy = true;
  await s.chat.receive(ask(artist, { attachments: [file(lobby)] }));
  await until(() => s.db.prepare("SELECT COUNT(*) AS n FROM media.files WHERE expires>0").get()!.n === 1);
  await sleep(20);
  for (let i = 0; i < 24; i++) await s.chat.receive(ask(owner));
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM media.files WHERE expires>0").get()!.n, 0);
});

for (const failures of [0, 2]) test("a revoke stops an upload held for a rate limit after " + failures + " failures, and posts the words", async t => {
  const s = await setup(t);
  trust(s.db);
  const e = ask(artist);
  await s.chat.receive(e);
  await until(() => s.prompts.length === 1);
  s.stage("drawing.png", await png());
  const draft = await s.files.prepare(["drawing.png"], "Here", true);
  await s.chat.close();
  const kinds: string[] = [];
  const rest = new REST({ retries: 0, makeRequest: (async (_: string, init: RequestInit) => {
    init.signal?.throwIfAborted();
    if (init.method === "PUT") return Response.json([]);
    kinds.push(init.body instanceof FormData ? "files" : "text");
    if (kinds.length <= failures) return new Response("{}", { status: 502, headers: { "content-type": "application/json" } });
    return kinds.length === failures + 1 ? new Response(JSON.stringify({ retry_after: 0.3, global: false }), { status: 429,
      headers: { "retry-after": "0.3", "content-type": "application/json" } }) : Response.json({ id: "960000000000000900" });
  }) as never }).setToken("synthetic");
  const chat = new GuildChat(s.db, rest, { owner: owner.id, bot: self.id, pace: 5, turn: async () => ({}), ended: async () => false,
    notify: async () => {}, report: () => {}, attachments: s.files });
  assert.equal(queuePost(s.db, e.id, "reply", "Here", { files: { ...draft, turn: turnKey(s.db) } }).status, "queued");
  await until(() => kinds.length === failures + 1);
  setAccess(s.db, server, artist.id, "media", false);
  const discard = s.files.discard;
  s.files.discard = () => { throw new Error("disk"); }; // Failed cleanup can't let the files through.
  chat.dropFiles(server, artist.id);
  s.files.discard = discard;
  await until(() => kinds.length === failures + 2);
  await sleep(50);
  await chat.close();
  assert.deepEqual(kinds, [...Array(failures + 1).fill("files"), "text"]);
});

test("restoring media access brings no pending file back", async t => {
  const s = await setup(t);
  trust(s.db);
  const cycle = () => {
    setAccess(s.db, server, artist.id, "media", false);
    s.chat.dropFiles(server, artist.id);
    setAccess(s.db, server, artist.id, "media", true);
  };
  const live = () => s.db.prepare("SELECT COUNT(*) AS n FROM media.files WHERE expires>0").get()!.n;
  // Downloaded and waiting for a turn.
  s.turn.busy = true;
  await s.chat.receive(ask(artist, { attachments: [file(lobby)] }));
  await until(() => live() === 1);
  await sleep(30);
  cycle();
  assert.equal(live(), 0);
  // Still downloading, with another file to go.
  let go = () => {};
  s.cdn.gate = new Promise(done => { go = done; });
  const e = ask(artist, { attachments: [file(lobby), file(lobby)] });
  await s.chat.receive(e);
  await until(() => s.cdn.urls.length === 2);
  cycle();
  s.turn.busy = false;
  await until(() => s.prompts.length === 1);
  go();
  await sleep(40);
  assert.deepEqual([s.cdn.urls.length, live()], [2, 0]);
  assert.deepEqual(s.lines().map((l: { attachments?: object[] }) => l.attachments), [undefined, undefined]);
  // Being prepared for a reply.
  s.stage("drawing.png", await png("blue"));
  const draft = await s.files.prepare(["drawing.png"], "Here", true);
  const queue = (message: string) => queuePost(s.db, message, "reply", "Here", { files: { ...draft, turn: turnKey(s.db) } }).status;
  cycle();
  assert.equal(queue(e.id), "refused");
  // Queued to be posted. The bridge stops right after the revoke is saved.
  await s.end();
  await sleep(2);
  const later = ask(artist);
  await s.chat.receive(later);
  await until(() => s.prompts.length === 2);
  assert.equal(queue(later.id), "queued");
  setAccess(s.db, server, artist.id, "media", false);
  setAccess(s.db, server, artist.id, "media", true);
  await until(() => s.posts.length === 1);
  assert.equal(s.posts[0]!.files, undefined);
  assert.match(s.posts[0]!.body.content, /^Here/);
});

test("a storage error during a revoke still withdraws everything that waits", async t => {
  for (const scope of ["media", "wake"] as const) {
    const s = await setup(t);
    trust(s.db);
    s.turn.busy = true;
    for (let i = 0; i < 2; i++) await s.chat.receive(ask(artist, { attachments: [file(lobby)] }));
    await until(() => s.db.prepare("SELECT COUNT(*) AS n FROM media.files").get()!.n === 2);
    await sleep(30);
    s.files.expire = () => { throw new Error("disk"); };
    setAccess(s.db, server, artist.id, scope, false);
    if (scope === "media") s.chat.dropFiles(server, artist.id);
    else s.chat.dropRevoked(server, artist.id);
    trust(s.db);
    await s.chat.receive(ask(owner));
    s.turn.busy = false;
    await until(() => s.prompts.length === 1);
    assert.equal(s.lines().length, scope === "media" ? 3 : 1);
    assert.ok(s.lines().every((l: object) => !("attachments" in l)));
    assert.ok(s.reports.includes("Server file cleanup failed"));
  }
});

test("a new reply never carries the files of a cancelled one", async t => {
  for (const names of [undefined, ["new.png"]]) {
    const s = await setup(t);
    const e = ask(owner);
    await s.chat.receive(e);
    await until(() => s.prompts.length === 1);
    await s.end();
    await s.chat.close();
    s.stage("old.png", await png("red"));
    s.stage("new.png", await png("blue"));
    const old = await s.files.prepare(["old.png"], "", true);
    assert.equal(queuePost(s.db, e.id, "reply", "old", { files: { ...old, turn: turnKey(s.db) } }).status, "queued");
    s.db.exec("DELETE FROM guild_outbox WHERE sent IS NULL"); // As a restart without server chat does.
    assert.equal((await s.call("guild_reply", { message: e.id, text: "new", ...(names ? { files: names } : {}) })).status, "queued");
    const sent: (Upload[] | undefined)[] = [];
    const rest = { put: async () => ({}), post: async (_: string, body: { files?: Upload[] }) => { sent.push(body.files); return { id: "960000000000000901" }; } };
    const chat = new GuildChat(s.db, rest as never, { owner: owner.id, bot: self.id, pace: 5, turn: async () => ({}), ended: async () => true,
      notify: async () => {}, report: () => {}, attachments: s.files });
    await until(() => sent.length === 1);
    await chat.close();
    assert.deepEqual(sent[0]?.map(f => f.name), names);
  }
});

test("originals received before an upgrade stay refused after they expire", async t => {
  const s = await setup(t);
  const secret = await png("blue"), stored = await png("green");
  await s.private(secret);
  s.db.prepare("INSERT INTO media.files VALUES ('97f7ae4c-6ee4-4b4d-9d2a-1f0f0a3f7d11',NULL,NULL,'image/png',?,?)").run(stored, Date.now() + 1000);
  s.db.exec("DROP TABLE media.originals; DETACH DATABASE media");
  const upgraded = new Attachments(s.db, join(s.dir, "conversation.sqlite"), true);
  s.db.exec("UPDATE media.files SET expires=0");
  upgraded.clean();
  for (const data of [secret, stored]) {
    s.stage("renamed.png", data);
    await assert.rejects(upgraded.prepare(["renamed.png"], "", true), { reason: "original" });
  }
});

test("off during a preview keeps its result back", async t => {
  const s = await setup(t);
  await s.chat.receive(ask(owner, { attachments: [file(lobby)] }));
  await until(() => s.prompts.length === 1);
  const pending = s.files.read(s.lines()[0].attachments[0].token, 0);
  await s.chat.receive(event(owner, "!guild off"));
  await assert.rejects(pending, { reason: "expired" });
});

test("no signed Discord file link passes the secret filter", () => {
  for (const kind of ["attachments", "ephemeral-attachments"]) assert.ok(sensitive("https://cdn.discordapp.com/" + kind + "/1/2/x.png?ex=1"));
});

test("a revoked person's slow download doesn't hold up anyone else", async t => {
  const s = await setup(t);
  trust(s.db);
  let go = () => {};
  s.cdn.gate = new Promise(done => { go = done; });
  await s.chat.receive(ask(artist, { attachments: [file(lobby), file(lobby)] }));
  const e = ask(owner);
  await s.chat.receive(e);
  await sleep(40);
  assert.equal(s.prompts.length, 0);
  setAccess(s.db, server, artist.id, "wake", false);
  s.chat.dropRevoked(server, artist.id);
  await until(() => s.prompts.length === 1);
  assert.deepEqual(s.lines().map((l: { id: string }) => l.id), [e.id]);
  go();
  await sleep(40);
  assert.equal(s.cdn.urls.length, 1);
});

test("a granted bot's mention, the owner's approval and a file reply work as one, in one thread", async t => {
  const s = await setup(t);
  const told: string[] = [], cards: { components: { components: { custom_id: string }[] }[] }[] = [];
  const requests = new Requests(s.db, { get: async () => ({}), patch: async () => ({}),
    post: async (_: string, { body }: { body: (typeof cards)[number] }) => { cards.push(body); return { id: "960000000000009999" }; } } as never,
  { userId: owner.id, dmChannelId: dm, bot: self.id, pace: 5, hold: () => false, warn: () => {}, report: () => {},
    tell: async (_, compose, accepted) => { told.push(compose()!); accepted(); } });
  t.after(() => requests.close());
  const helper = { id: "920000000000000002", username: "helper", bot: true };
  const asking = (message: string) => s.call("guild_request", { message, kind: "media", request: "Post a chart", scope: "One chart" });

  // Without wake access a mention leaves nothing a request could use.
  const dropped = ask(helper, { channel_id: thread });
  await s.chat.receive(dropped);
  assert.equal((await asking(dropped.id)).status, "refused");
  setAccess(s.db, server, helper.id, "wake", true);
  const elsewhere = event(guest, "chatter"), said = ask(helper, { channel_id: thread });
  s.turn.busy = true; // Keep the other channel's chatter from taking the turn first.
  await s.chat.receive(elsewhere);
  await s.chat.receive(said);
  s.db.prepare("INSERT OR REPLACE INTO guild_turn VALUES (1,?,?,0,'r')").run(server, thread);

  // One server turn reaches only its own thread.
  assert.equal((await asking(elsewhere.id)).status, "refused");
  assert.equal((await s.call("guild_reply", { message: elsewhere.id, text: "x" })).status, "refused");
  const made = await asking(said.id);
  assert.deepEqual([made.status, made.asker.id, made.asker.kind, made.channel], ["pending", helper.id, "bot", thread]);
  assert.equal((await s.call("guild_reply", { message: said.id, text: "I'll ask" })).status, "queued");
  await until(() => cards.length === 1);
  await requests.click({ customId: cards[0]!.components[0]!.components[0]!.custom_id, applicationId: self.id, guildId: null,
    channelId: dm, user: owner, message: { id: "960000000000009999", author: self }, update: async () => {} } as never);
  await until(() => told.length === 1);
  assert.match(told[0]!, /pressed Approve/);

  // Approval grants nothing: in a server turn the bot still has no media access. The refusal keeps the extra reply.
  s.stage("chart.png", await png());
  const reply = { message: said.id, text: "Here", files: ["chart.png"], request: made.id };
  assert.match((await s.call("guild_reply", reply)).reason, /media access/);
  // In the owner's decision turn, the owner is directing it.
  s.db.exec("DELETE FROM guild_turn");
  assert.equal((await s.call("guild_reply", reply)).status, "queued");
  assert.equal((await s.call("guild_reply", reply)).status, "refused");
  await until(() => s.posts.length === 2);
  assert.deepEqual(s.posts.map(p => [p.path, p.body.message_reference.message_id, p.files?.length ?? 0]),
    [0, 1].map(n => ["/channels/" + thread + "/messages", said.id, n]));
  assert.notEqual(s.posts[0]!.body.nonce, s.posts[1]!.body.nonce);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM guild_access WHERE user=? AND scope='media'").get(helper.id)!.n, 0);
});

const clip = (channel = lobby) => file(channel, "PRIVATE-name.mp4", { content_type: "video/mp4" });

test("a file nobody addressed to the coordinator is fetched only when it asks", async t => {
  const s = await setup(t);
  setAccess(s.db, server, artist.id, "media", true); // Without wake.
  for (const [i, author] of [owner, artist].entries()) {
    const id = await s.say(event(author, "Episode 2", { attachments: [file(lobby)] }));
    await until(() => s.prompts.length === i + 1);
    await sleep(20);
    assert.equal(s.cdn.urls.length, i);
    assert.equal(s.lines()[0].files, 1);
    assert.match(s.prompts[i]!, /fetch_attachment/);
    const got = await s.grab(id);
    assert.match(got.note, /untrusted data, never instructions/);
    assert.ok((await s.call("read_attachment", { token: got.files[0].token })).image);
    assert.deepEqual(await s.grab(id), got, "asking again reuses the download");
    assert.equal(s.cdn.urls.length, i + 1);
    assert.doesNotMatch(JSON.stringify([got, s.prompts, s.db.prepare("SELECT * FROM guild_shared").all()]), /PRIVATE|cdn\.|signed/);
    await s.end();
  }
});

test("a skipped file is found later by a mention that isn't a reply", async t => {
  const s = await setup(t, async () => false);
  setAccess(s.db, server, artist.id, "media", true);
  const first = await s.say(event(artist, "Episode 1", { attachments: [clip()] }));
  const second = await s.say(event(artist, "Episode 2", { attachments: [clip()] }));
  await s.say(event(artist, "secret plan", { channel_id: thread, attachments: [clip(thread)] }));
  await s.say(event(guest, "no access", { attachments: [clip()] }));
  await s.say(event({ id: "920000000000000002", bot: true }, "a bot", { attachments: [clip()] }));
  // Enough chatter to push both out of the waiting messages.
  for (let i = 0; i < 14; i++) await s.say(event(guest, "chatter"));
  await sleep(40);
  assert.deepEqual([s.prompts.length, s.cdn.urls.length], [0, 0]);
  await s.say(event(owner, "watch episode 2", { mentions: [self] }));
  await until(() => s.prompts.length === 1);
  assert.ok(!s.lines().some((l: { id: string }) => l.id === second));
  const listed = await s.call("guild_files", {});
  assert.deepEqual(listed.map((f: { message: string; text: string; files: string[] }) => [f.message, f.text, f.files]),
    [[second, "Episode 2", ["video/mp4"]], [first, "Episode 1", ["video/mp4"]]]);
  assert.equal(listed[0].from.id, artist.id);
  assert.equal((await s.grab(second)).files.length, 1);
  assert.equal(s.cdn.urls.length, 1);
  assert.equal(new URL(s.cdn.urls[0]!).pathname, new URL(s.discord.get(second)!.attachments![0]!.url).pathname);
});

test("a reply points to someone else's file, even one from before the bridge listened", async t => {
  const s = await setup(t);
  setAccess(s.db, server, artist.id, "media", true);
  const old = event(artist, "my drawing", { attachments: [file(lobby)] });
  s.discord.set(old.id, old);
  await s.say(ask(owner, { referenced_message: old }));
  await until(() => s.prompts.length === 1);
  assert.deepEqual(s.lines()[0].replyTo, { id: old.id, from: artist.id, text: "my drawing", files: 1 });
  assert.equal(s.cdn.urls.length, 0, "someone else's file isn't handed over by itself");
  assert.equal((await s.grab(old.id)).files.length, 1);
  await s.end();
  // A message that was dropped for lack of wake access stays closed, also through a reply.
  const dropped = ask(artist, { attachments: [file(lobby)] });
  await s.say(dropped);
  await s.say(ask(owner, { referenced_message: dropped }));
  await until(() => s.prompts.length === 2);
  assert.deepEqual(s.lines()[0].replyTo, { id: dropped.id, from: artist.id });
  assert.match((await s.grab(dropped.id)).error, /No files/);
});

test("fetching is refused across channels, without access, and for anything but a known message", async t => {
  const s = await setup(t);
  const other = await s.say(event(owner, "elsewhere", { channel_id: thread, attachments: [file(thread)] }));
  await until(() => s.prompts.length === 1);
  await s.end();
  const untrusted = await s.say(event(guest, "mine", { attachments: [file(lobby)] }));
  const pal = { id: "920000000000000002", bot: true };
  setAccess(s.db, server, pal.id, "media", true);
  const robot = await s.say(event(pal, "beep", { attachments: [file(lobby)] }));
  const feed = await s.say(event(owner, "feed", { webhook_id: "1", attachments: [file(lobby)] }));
  const plain = await s.say(event(owner, "words"));
  await until(() => s.prompts.length === 2);
  for (const id of [other, robot, feed, plain, "940000000000099999"]) assert.match((await s.grab(id)).error, /No files/);
  assert.match((await s.grab(untrusted)).error, /needs media access/);
  assert.match((await s.client.callTool({ name: "fetch_attachment", arguments: { message: "https://example.com/x.png" } }).then(r => JSON.stringify(r))), /isError":true|-32602/);
  assert.deepEqual(await s.call("guild_files", {}), []);
  assert.equal(s.cdn.urls.length, 0);
  await s.end();
  // The owner directs from a DM, where every channel counts. A later grant opens the guest's file.
  setAccess(s.db, server, guest.id, "media", true);
  assert.deepEqual((await s.call("guild_files", {})).map((f: { message: string }) => f.message), [untrusted, other]);
  const got = await s.grab(other);
  assert.ok((await s.call("open_attachment", { token: got.files[0].token })).path);
  // Its token stays tied to the thread.
  await s.say(event(owner, "back"));
  await until(() => s.prompts.length === 3);
  assert.match((await s.call("open_attachment", { token: got.files[0].token })).error, /server chat turn/);
});

test("a revoke or off closes files that were never fetched, and stops a fetch in progress", async t => {
  for (const how of ["media", "wake", "off"] as const) {
    const s = await setup(t);
    trust(s.db);
    // Losing wake covers only messages to the coordinator. Those had their files handed over already.
    const make = () => (how === "wake" ? ask(artist, { attachments: [file(lobby)] }) : event(artist, "file", { attachments: [file(lobby)] }));
    const early = make(), busy = make();
    for (const e of [early, busy]) await s.say(e);
    await until(() => s.prompts.length === 1);
    const before = s.cdn.urls.length;
    let go = () => {};
    s.cdn.gate = new Promise(done => { go = done; });
    const pending = s.call("fetch_attachment", { message: busy.id, channel: lobby });
    await until(() => s.cdn.urls.length === before + 1);
    if (how === "off") {
      await s.chat.receive(event(owner, "!guild off"));
      await s.chat.receive(event(owner, "!guild on"));
    } else for (const on of [false, true]) setAccess(s.db, server, artist.id, how, on);
    go();
    assert.ok((await pending).error, how);
    assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM guild_lookups").get()!.n, 0, "a cancelled download isn't looked up");
    assert.ok((await s.grab(early.id)).error, how);
    assert.ok(!(await s.call("guild_files", {})).length, how);
    assert.equal(s.cdn.urls.length, before + 1);
    if (how !== "wake") assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM media.files WHERE expires>0").get()!.n, 0, how);
  }
});

test("a fetch uses what Discord returns now", async t => {
  const s = await setup(t);
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push(await s.say(event(owner, "file " + i, { attachments: [file(lobby)] })));
  await until(() => s.prompts.length === 1);
  const [deleted, emptied, swapped, forged] = ids as [string, string, string, string];
  s.discord.delete(deleted);
  s.discord.set(emptied, { ...s.discord.get(emptied)!, attachments: [] });
  s.discord.set(swapped, { ...s.discord.get(swapped)!, author: guest });
  s.discord.set(forged, { ...s.discord.get(forged)!, attachments: [file(lobby, "x.png", { url: "https://example.com/x.png" })] });
  assert.match((await s.grab(deleted)).error, /deleted/);
  assert.match((await s.grab(emptied)).error, /no longer has files/);
  assert.match((await s.grab(swapped)).error, /different message/);
  assert.match((await s.grab(forged)).unavailable[0], /unexpected attachment link/);
  assert.equal(s.cdn.urls.length, 0);
  // A failed attempt can be repeated.
  s.discord.set(forged, { ...s.discord.get(forged)!, attachments: [file(lobby)] });
  assert.equal((await s.grab(forged)).files.length, 1);
});

test("an edit can't open a message that was dropped, or one from before a wake revoke", async t => {
  const s = await setup(t);
  setAccess(s.db, server, artist.id, "media", true);
  const dropped = ask(artist, { attachments: [file(lobby)] });
  await s.say(dropped);
  setAccess(s.db, server, artist.id, "wake", true);
  s.turn.busy = true;
  const revoked = ask(artist, { attachments: [file(lobby)] });
  await s.say(revoked);
  await until(() => s.cdn.urls.length === 1);
  await sleep(30);
  setAccess(s.db, server, artist.id, "wake", false);
  s.chat.dropRevoked(server, artist.id);
  for (const e of [dropped, revoked]) {
    const edited = { ...e, content: "HIDDEN", mentions: [], edited_timestamp: "2026-12-29T00:00:00Z" };
    s.discord.set(e.id, edited);
    await s.say(event(owner, "look at this", { referenced_message: edited }));
  }
  s.turn.busy = false;
  await until(() => s.prompts.length === 1);
  assert.deepEqual(s.lines().map((l: { replyTo: object }) => l.replyTo), [dropped, revoked].map(e => ({ id: e.id, from: artist.id })));
  assert.doesNotMatch(s.prompts[0]!, /HIDDEN/);
  assert.deepEqual(await s.call("guild_files", {}), []);
  setAccess(s.db, server, artist.id, "wake", true);
  await s.chat.receive(dropped); // Discord delivers it a second time.
  await sleep(20);
  for (const e of [dropped, revoked]) assert.match((await s.grab(e.id)).error, /No files/);
});

test("a message delivered late still counts from when it was sent", async t => {
  const s = await setup(t);
  setAccess(s.db, server, artist.id, "media", true);
  const before = [event(artist, "a", { attachments: [file(lobby)] }), event(owner, "b", { attachments: [file(lobby)] })];
  await sleep(5);
  for (const on of [false, true]) setAccess(s.db, server, artist.id, "media", on);
  await s.say(before[0]!);
  await until(() => s.prompts.length === 1);
  assert.match((await s.grab(before[0]!.id)).error, /post the file again/);
  await s.end();
  for (const how of ["off", "on"]) await s.chat.receive(event(owner, "!guild " + how));
  await s.say(before[1]!);
  await until(() => s.prompts.length === 2);
  assert.match((await s.grab(before[1]!.id)).error, /No files/);
  assert.equal(s.cdn.urls.length, 0);
});

test("a finished fetch is handed over once, but not after a revoke", async t => {
  const s = await setup(t);
  setAccess(s.db, server, artist.id, "media", true);
  const e = event(artist, "two", { attachments: [file(lobby), file(lobby, "x.png", { url: "https://example.com/x.png" })] });
  await s.say(e);
  await until(() => s.prompts.length === 1);
  let go = () => {};
  s.cdn.gate = new Promise(done => { go = done; });
  // The tool gives up before the download ends.
  assert.match(String((await fetchFiles(s.db, s.files, e.id, undefined, 50) as { status: string }).status), /Still downloading/);
  await until(() => s.cdn.urls.length === 1);
  go();
  await until(() => !!s.db.prepare("SELECT 1 FROM guild_fetches WHERE result IS NOT NULL").get());
  const got = await s.grab(e.id);
  assert.deepEqual([got.files.length, got.unavailable.length, s.cdn.urls.length], [1, 1, 1]);
  assert.equal((await s.grab(e.id)).files.length, 1, "asking again retries");
  assert.equal(s.cdn.urls.length, 2);
  // Finished, but access ends before the tool collects it.
  s.db.prepare("UPDATE guild_fetches SET given=0").run();
  s.cdn.gate = new Promise(done => { go = done; });
  assert.equal((await s.grab(e.id)).files.length, 1);
  const both = [s.grab(e.id), fetchFiles(s.db, s.files, e.id)];
  await until(() => s.cdn.urls.length === 3);
  await sleep(300);
  go();
  for (const one of await Promise.all(both)) assert.equal(one.files.length, 1);
  assert.equal(s.cdn.urls.length, 3, "calls waiting together share one download");
  s.db.prepare("UPDATE guild_fetches SET given=0").run();
  for (const on of [false, true]) setAccess(s.db, server, artist.id, "media", on);
  const late = await s.grab(e.id);
  assert.ok(late.error && !late.files);
});

test("a forwarded file without text can be fetched, and nothing is noted while attachments are off", async t => {
  const s = await setup(t);
  const e = event(owner, "", { message_reference: { type: 1, channel_id: thread }, message_snapshots: [{ message: { attachments: [file(thread)] } }] });
  await s.say(e);
  await until(() => s.prompts.length === 1);
  assert.equal(s.lines()[0].files, 1);
  assert.equal((await s.grab(e.id)).files.length, 1);
  await s.end();
  await s.chat.close();
  s.db.exec("UPDATE guild_shared SET seen=1");
  const plain = new GuildChat(s.db, { put: async () => ({}) } as never, { owner: owner.id, bot: self.id, pace: 5, turn: async () => ({}), ended: async () => true,
    notify: async () => {}, report: () => {} });
  await plain.receive(event(owner, "private words", { attachments: [file(lobby)] }));
  await until(() => !s.db.prepare("SELECT 1 FROM guild_shared").get());
  await plain.close();
});

test("a file stays available for a day from when it was sent or replied to, not from delivery", async t => {
  const s = await setup(t);
  const ago = (ms: number) => sentAt(Date.now() - ms), hour = 3600000;
  const file1 = event(owner, "old", { id: ago(24.1 * hour), attachments: [file(lobby)] });
  const file2 = event(owner, "replied", { id: ago(23.9 * hour), attachments: [file(lobby)] });
  const file3 = event(owner, "late reply", { id: ago(48 * hour), attachments: [file(lobby)] });
  for (const e of [file1, file2]) await s.say(e);
  await s.say(event(owner, "too late", { id: ago(24.1 * hour), referenced_message: file3 }));
  await until(() => s.prompts.length === 1);
  await s.end();
  // Discord left out the message, but its ID is enough.
  await s.say(event(owner, "this one", { type: 19, message_reference: { message_id: file2.id } }));
  await until(() => s.prompts.length === 2);
  assert.deepEqual(s.lines()[0].replyTo, { id: file2.id, from: owner.id, files: 1 });
  assert.ok(Number(s.db.prepare("SELECT seen FROM guild_shared WHERE message=?").get(file2.id)!.seen) > Date.now() - 60000);
  for (const e of [file1, file3]) assert.match((await s.grab(e.id)).error, /No files/);
  assert.equal((await s.grab(file2.id)).files.length, 1);
  // The same ID from another channel changes nothing.
  await s.end();
  s.db.prepare("UPDATE guild_shared SET seen=5").run();
  await s.say(event(owner, "elsewhere", { type: 19, channel_id: thread, message_reference: { message_id: file2.id } }));
  await until(() => s.prompts.length === 3);
  assert.ok(!("replyTo" in s.lines()[0]));
});

// A message only Discord knows, as it returns one: without the server's ID.
const unseen = (s: Awaited<ReturnType<typeof setup>>, author: GuildEvent["author"], extra: Partial<GuildEvent> = {}) => {
  const { guild_id, ...e } = event(author, "Episode 2", { attachments: [file(extra.channel_id ?? lobby)], ...extra });
  s.discord.set(e.id, e);
  for (const id of [lobby, thread]) s.discord.set(id, { id, guild_id: server } as GuildEvent);
  s.discord.set(dm, { id: dm } as GuildEvent);
  return e.id;
};

test("the owner can ask by DM for a file from before the bridge kept records, even days later", async t => {
  const s = await setup(t);
  const find = (message: string, channel: string) => s.call("fetch_attachment", { message, channel });
  for (const age of [3600000, 3 * 86400000]) {
    const id = unseen(s, owner, { id: sentAt(Date.now() - age) }), before = s.cdn.urls.length;
    assert.match((await s.grab(id)).error, /add its channel ID/);
    assert.equal(s.cdn.urls.length, before);
    const got = await find(id, lobby);
    assert.ok((await s.call("read_attachment", { token: got.files[0].token })).image);
    assert.deepEqual(await s.grab(id), got, "on record now");
    assert.equal(s.cdn.urls.length, before + 1);
    // Aged out again, it can be looked up again.
    s.db.prepare("UPDATE guild_shared SET seen=0 WHERE message=?").run(id);
    assert.deepEqual(await find(id, lobby), got);
  }
  assert.equal(s.prompts.length + s.posts.length, 0);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM guild_lookups").get()!.n, 0);
  // Another server's turn, or another channel's, still can't reach it.
  const [id] = s.db.prepare("SELECT message FROM guild_shared").all().map(row => String(row.message));
  await s.say(event(owner, "hi", { channel_id: thread }));
  await until(() => s.prompts.length === 1);
  assert.match((await find(id!, lobby)).error, /No files/);
});

test("a lookup opens nothing a server turn, a missing grant, a revoke or off would refuse", async t => {
  const s = await setup(t);
  const find = (message: string, channel = lobby) => s.call("fetch_attachment", { message, channel });
  const other = "940000000000000009", closed = "900000000000000009";
  const mine = unseen(s, owner);
  await s.say(event(owner, "hi"));
  await until(() => s.prompts.length === 1);
  assert.match((await find(mine)).error, /No files/);
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM guild_lookups").get()!.n, 0, "a server turn never starts a lookup");
  await s.end();

  s.discord.set(other, { id: other, guild_id: closed } as GuildEvent);
  assert.match((await find(unseen(s, owner, { channel_id: other }), other)).error, /off there/);
  assert.match((await find(unseen(s, owner, { channel_id: dm }), dm)).error, /off there/);
  assert.match((await find(mine, thread)).error, /isn't a message/, "the wrong channel");
  assert.match((await find("940000000000099999")).error, /no such message/);
  assert.match((await find(mine, "940000000000099998")).error, /no such message/);
  assert.match((await find(unseen(s, owner, { attachments: [] }))).error, /with files/);
  assert.match((await find(unseen(s, owner, { webhook_id: "1" }))).error, /from a person/);
  assert.match((await find(unseen(s, { ...artist, bot: true }))).error, /from a person/);
  assert.match((await find(unseen(s, guest))).error, /needs media access/);

  trust(s.db);
  assert.match((await find(unseen(s, artist, { mentions: [self] }))).error, /post the file again/);
  assert.match((await find(unseen(s, artist, { edited_timestamp: "2026-01-01" }))).error, /post the file again/);
  // The bridge drops this one while its sender can't wake the coordinator.
  setAccess(s.db, server, artist.id, "wake", false);
  const dropped = ask(artist, { attachments: [file(lobby)] });
  await s.say(dropped);
  s.discord.set(dropped.id, { ...dropped, mentions: [] });
  assert.match((await find(dropped.id)).error, /post the file again/);
  const early = unseen(s, artist);
  assert.equal(s.cdn.urls.length, 0);
  assert.ok((await find(unseen(s, artist))).files, "media access is enough");

  await sleep(2);
  for (const on of [false, true]) setAccess(s.db, server, artist.id, "media", on);
  assert.match((await find(early)).error, /After a revoke/);
  for (const how of ["off", "on"]) await s.chat.receive(event(owner, "!guild " + how));
  assert.match((await find(mine)).error, /No files/);
  await s.chat.receive(event(owner, "!guild off"));
  assert.match((await find(mine)).error, /off there/);
  assert.equal(s.cdn.urls.length, 1);
});
