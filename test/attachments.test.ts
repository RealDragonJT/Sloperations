import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { REST } from "discord.js";
import sharp from "sharp";
import { Attachments } from "../src/attachments.js";
import { checkBatch, download, MiB, validate } from "../src/media.js";
import { deliver, openStore, policy } from "../src/continuity.js";
import { Coordinator } from "../src/coordinator.js";
import { sendPrivate } from "../src/private-send.js";
import { noteDM } from "../src/activity.js";
import { execFileSync } from "node:child_process";

const channel = "112233445566778899";
const profile = { project: "test", bot: "bot", userId: "owner", dmChannelId: channel };
const config = policy({ COORDINATOR_QUIET_HOURS: "23-7", COORDINATOR_ATTACHMENTS: "true" });
const message = { id: "1", author: { id: "owner" }, content: "", type: 0, channel_id: channel };
const text = Buffer.from("first line\n" + "z".repeat(4100));
const image = () => sharp({ create: { width: 80, height: 32, channels: 3, background: "red" } }).png().toBuffer();
const meta = (filename: string, size: number, id = "221133445566778899") => ({
  id, filename, size, url: "https://cdn.discordapp.com/attachments/" + channel + "/" + id + "/file?ex=private",
});

function setup(t: TestContext, video = false, nativeVideo = false) {
  const folder = mkdtempSync(join(tmpdir(), "private-dm-"));
  const path = join(folder, "state.sqlite");
  const db = openStore(path, profile.project, profile, { ...config, video, nativeVideo });
  const files = new Attachments(db, path, video);
  const client = new Client({ name: "test", version: "1" });
  t.after(async () => {
    await client.close();
    db.close();
    rmSync(folder, { recursive: true, force: true });
  });
  const connect = () => client.connect(new StdioClientTransport({ command: process.execPath,
    args: ["dist/src/companion-stdio.js", path, profile.project] }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: args });
    assert.ok(!response.isError, JSON.stringify(response.content).slice(0, 120));
    const part = (response.content as { type: string; data: string; text: string }[])[0]!;
    return part.type === "image" ? Buffer.from(part.data, "base64") : JSON.parse(part.text);
  };
  return { db, files, connect, call, client, path };
}

test("image-only, captioned and mixed DMs pass scoped tokens once and expose real image and paged text over stdio", async t => {
  const { files, connect, call, path, client } = setup(t);
  await connect();
  const png = await image();
  const a = meta("ignored.png", png.length);
  const b = meta("note.ts", text.length, "123456789012345678");
  let downloads = 0;
  const inputs: string[] = [];
  const coordinator = new Coordinator(path, { ...profile, eventsReady: () => true, provider: "p", model: "m",
    attachments: { receive: (items, bound) => files.receive(items, bound, async (url, init) => {
      downloads++;
      assert.equal(init?.redirect, "error");
      return new Response(String(url) === a.url ? png : text);
    }) } }, async (args, input) => {
      if (args[1] === "show") return JSON.stringify({ thread: { threadId: "chat", pendingRequestCount: 0 } });
      inputs.push(input!);
      return JSON.stringify({ threadId: "chat", status: "completed", reply: "got it" });
    });
  const replies: string[] = [];
  const send = async (s: string) => { replies.push(s); };
  try {
    const dm = { ...message, attachments: [a] };
    for (const extra of [{ author: { id: "foreign" } }, { guild_id: "guild" }, { type: 19 }, { webhook_id: "webhook" },
      { message_reference: { message_id: "ref" } }, { author: { id: "owner", bot: true } }]) {
      await coordinator.receive({ ...dm, ...extra }, send);
    }
    assert.equal(downloads, 0);
    await Promise.all([coordinator.receive(dm, send), coordinator.receive(dm, send)]);
    await coordinator.receive({ ...dm, id: "2", content: "compare", attachments: [a, b, a] }, send);
    assert.equal(downloads, 4);
    assert.equal(inputs.length, 2);
    assert.equal(replies.length, 2);
    assert.ok(inputs[1]!.endsWith("compare"));
    assert.doesNotMatch(inputs.join(""), /cdn\.|ignored\.png|first line|ex=private|base64/);
    const tokens = [...inputs[1]!.matchAll(/"token":"(.*?)"/g)].map(m => m[1]!);
    assert.equal(new Set(tokens).size, 3);
    const data = await call("read_attachment", { token: tokens[0] });
    const { info, data: rgb } = await sharp(data).raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.width, 80);
    assert.ok(rgb[0]! > 245 && rgb[1]! < 5 && rgb[2]! < 5);
    const first = await call("read_attachment", { token: tokens[1] });
    const last = await call("read_attachment", { token: tokens[1], offset: first.nextOffset });
    assert.equal(first.untrustedText + last.untrustedText, text.toString());
    assert.equal(last.nextOffset, null);
    files.clean(Date.now() + 86400001);
    assert.ok((await client.callTool({ name: "read_attachment", arguments: { token: tokens[0] } })).isError);
    await coordinator.receive({ ...dm, id: "3", content: "do this", attachments: [a, { ...b, url: "http://localhost" }] }, send);
    assert.equal(inputs.length, 3);
    assert.match(inputs[2]!, /"index":1/);
    assert.ok(inputs[2]!.endsWith("do this"));
    assert.match(replies.at(-2)!, /File 2: Discord provided/);
  } finally { await coordinator.close(); }
});

test("reject CDN confusion, redirects, mismatched metadata, streams, decoders and budgets", async () => {
  const file = meta("image.png", 4);
  for (const url of ["http://localhost", file.url.replace(channel, "123456789012345678"),
    file.url.replace(file.id, channel), file.url.replace(".com/", ".com.example/"),
    file.url.replace("https://", "https://user@"), file.url.replace("file", "a%2fb")]) {
    let called = false;
    await assert.rejects(download({ ...file, url }, channel, async () => { called = true; return new Response(); }));
    assert.equal(called, false);
  }
  for (const response of [new Response("abcd", {status: 302}), new Response(Buffer.alloc(5)),
    new Response(Buffer.alloc(3)), new Response("abcd"), new Response(Buffer.alloc(4))]) {
    await assert.rejects(download(file, channel, async () => response));
  }
  for (const sizes of [[0], [-1], [1, 2, 3, 4, 5], [8 * MiB, 1]]) assert.throws(() => checkBatch(sizes));
  await assert.rejects(validate(Buffer.from([255, 255]), "text/plain", false));
  await assert.rejects(validate(await image(), "image/webp", false));
  await assert.rejects(validate(Buffer.from("%PDF-1.4\n%%EOF"), "application/pdf", false));
});

test("extract a small PDF in the bounded parser process", async () => {
  const stream = "BT /F1 12 Tf 72 720 Td (Readable example) Tj ET";
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream"];
  let pdf = "%PDF-1.4\n";
  let xref = "xref\n0 6\n0000000000 65535 f \n";
  for (const [i, value] of objects.entries()) {
    xref += String(pdf.length).padStart(10, "0") + " 00000 n \n";
    pdf += (i + 1) + " 0 obj\n" + value + "\nendobj\n";
  }
  pdf += xref + "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" + pdf.length + "\n%%EOF\n";
  const result = await validate(Buffer.from(pdf), "application/pdf", false);
  assert.match(result.data.toString(), /Readable example/);
});

test("file queue survives staging changes, respects quiet hours and sends exact bytes through Discord REST with one receipt", async t => {
  const { db, files, connect, call } = setup(t);
  await connect();
  const png = await image();
  const names = ["chart.png", "report.md"];
  writeFileSync(join(files.folder, names[0]!), png);
  writeFileSync(join(files.folder, names[1]!), text);
  const args = { id: "report", caption: "Results", names };
  assert.equal((await call("send_owner_files", args)).status, "queued");
  assert.equal((await call("send_owner_files", args)).duplicate, true);
  writeFileSync(join(files.folder, names[1]!), "changed");
  let requests = 0;
  const rest = new REST({ retries: 0, makeRequest: async (url, init) => {
    requests++;
    assert.ok(url.endsWith("/channels/" + channel + "/messages"));
    const form = await new Response(init.body as BodyInit).formData();
    const payload = JSON.parse(String(form.get("payload_json")));
    assert.equal(payload.content, args.caption);
    assert.equal(payload.enforce_nonce, true);
    assert.deepEqual(payload.allowed_mentions.parse, []);
    for (const [i, expected] of [png, text].entries()) {
      const file = form.get("files[" + i + "]") as File;
      assert.equal(file.name, names[i]);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), expected);
    }
    return Response.json({ id: "receipt", channel_id: channel, attachments: [{ size: png.length }, { size: text.length }] }) as unknown as Awaited<ReturnType<REST["options"]["makeRequest"]>>;
  }}).setToken("fixture");
  const discord = { send: sendPrivate(rest, channel), async edit() { assert.fail(); } };
  const now = new Date().setUTCHours(1, 0, 0, 0);
  await deliver(db, discord, () => now, undefined, files);
  assert.equal(requests, 0);
  noteDM(db, profile, { ...message, attachments: [meta("file.png", 123)],
    id: String(BigInt(now - 1420070400000) << 22n) }, now);
  await deliver(db, discord, () => now, undefined, files);
  await deliver(db, discord, () => now, undefined, files);
  assert.equal(requests, 1);
  assert.equal((await call("delivery_status", { id: args.id })).status, "delivered");
  assert.equal(db.prepare("SELECT count(*) AS n FROM media.files").get()?.n, 0);
});

test("refuse paths, links, sensitive files, spoofed formats and captions. Never replay ambiguous uploads", async t => {
  const { db, files, connect, call } = setup(t);
  await connect();
  const write = (name: string, data: string) => writeFileSync(join(files.folder, name), data);
  write("config.json", "{}");
  write("note.txt", "api_key = example");
  write("fake.jpg", "no");
  write("link.txt", "file");
  linkSync(join(files.folder, "link.txt"), join(files.folder, "hard.txt"));
  const bad = ["../note.txt", "C:\\note.txt", "note.txt", "config.json", "fake.jpg", "hard.txt", "other.exe"];
  if (process.platform !== "win32") {
    symlinkSync(join(files.folder, "link.txt"), join(files.folder, "alias.txt"));
    bad.push("alias.txt");
  }
  for (const name of bad) await assert.rejects(files.prepare([name], ""));
  write("clean.txt", "OK");
  await assert.rejects(files.prepare(["clean.txt"], "https://cdn.discordapp.com/attachments/1/2/private"));
  const args = { id: "lost", names: ["clean.txt"] };
  await call("send_owner_files", args);
  let count = 0;
  const discord = { async send() { count++; throw new Error(); }, async edit() {} };
  const clock = () => new Date().setUTCHours(12);
  await assert.rejects(deliver(db, discord, clock, undefined, files));
  await deliver(db, discord, clock, undefined, files);
  assert.equal(count, 1);
  assert.equal((await call("delivery_status", { id: args.id })).status, "unconfirmed");
  await call("send_owner_files", { ...args, id: "missing" });
  db.exec("DELETE FROM media.files");
  await assert.rejects(deliver(db, discord, clock, undefined, files));
  assert.equal(count, 1);
  assert.equal((await call("delivery_status", { id: "missing" })).status, "unavailable");
});

test("caption survives an unreadable file, safe reason is logged once and empty fallback stays out of T3", async t => {
  const { files, path } = setup(t);
  const reports: string[] = [], inputs: string[] = [], replies: string[] = [];
  const send = async (s: string) => { replies.push(s); };
  const coordinator = new Coordinator(path, { ...profile, eventsReady: () => true, provider: "p", model: "m",
    report: s => reports.push(s),
    attachments: { receive: (items, bound) => files.receive(items, bound, async () =>
      new Response("confidential error", { status: 403 })) } }, async (args, input) => {
      if (args[1] === "show") return JSON.stringify({ thread: { threadId: "chat", pendingRequestCount: 0 } });
      inputs.push(input!);
      return JSON.stringify({ threadId: "chat", status: "completed", reply: "ok" });
    });
  try {
    const event = { ...message, content: "owner context", attachments: [meta("confidential.png", 12)] };
    await coordinator.receive(event, send);
    await coordinator.receive(event, send);
    assert.equal(inputs.length, 1);
    assert.ok(inputs[0]!.endsWith("owner context"));
    assert.match(replies[0]!, /File 1: The download failed/);
    assert.equal(reports.length, 1);
    assert.match(reports[0]!, /"reason":"download","status":403/);
    assert.doesNotMatch([...inputs, ...replies, ...reports].join(""), /confidential|cdn\.|ex=private/);
    await coordinator.receive({ ...event, id: "2", content: "" }, send);
    assert.equal(inputs.length, 1);
    assert.equal(reports.length, 2);
  } finally { await coordinator.close(); }
});

test("image MIME aliases and missing extensions tolerate encoded wire sizes but require matching formats", async () => {
  const jpeg = await sharp(await image()).jpeg().toBuffer();
  const file = { ...meta("Screenshot", jpeg.length), content_type: "image/jpg" };
  const serve = async () => new Response(jpeg, { headers: { "Content-Type": "image/jpeg",
    "Content-Encoding": "gzip", "Content-Length": "10" } });
  assert.equal((await download(file, channel, serve)).type, "image/jpeg");
  assert.equal((await download({ ...file, filename: "image.jpg" }, channel, serve)).type, "image/jpeg");
  assert.equal((await download({ ...file, size: 1 }, channel, serve)).type, "image/jpeg");
  await assert.rejects(download({ ...file, filename: "spoof.png" }, channel, serve), { reason: "mismatch" });
  await assert.rejects(download({ ...file, content_type: "image/png" }, channel, async () => new Response(jpeg)),
    { reason: "image" });
});

test("camera JPEGs use the complete response despite smaller or larger Discord sizes", async () => {
  const jpeg = await sharp(await image()).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  for (const size of [1, jpeg.length + 100, 9 * MiB]) {
    const file = { ...meta("camera.jpg", size), content_type: "image/jpeg" };
    const result = await download(file, channel, async () => new Response(jpeg,
      { headers: { "Content-Length": String(jpeg.length), "Content-Type": "image/jpeg" } }));
    const preview = await sharp(result.data).metadata();
    assert.deepEqual([preview.width, preview.height, preview.exif], [32, 80, undefined]);
  }
  for (const ext of ["png", "webp"] as const) {
    const body = await sharp(jpeg)[ext]().toBuffer();
    assert.equal((await download(meta("shot." + ext, 1), channel, async () => new Response(body))).type, "image/jpeg");
  }
});

test("image intake rejects incomplete transfers, truncated or corrupt images and oversized inputs", async () => {
  const png = await image();
  const jpeg = await sharp(png).jpeg().toBuffer();
  const file = meta("photo.jpg", jpeg.length);
  for (const length of [jpeg.length - 1, jpeg.length + 1]) {
    await assert.rejects(download(file, channel, async () => new Response(jpeg,
      { headers: { "Content-Length": String(length) } })), { reason: "length" });
  }
  const huge = await sharp({ create: { width: 5001, height: 5000, channels: 3, background: "red" } }).jpeg().toBuffer();
  for (const body of [jpeg.subarray(0, -2), Buffer.alloc(42), huge]) {
    await assert.rejects(download(file, channel, async () => new Response(body)), { reason: "image" });
  }
  await assert.rejects(download(meta("shot.png", 1), channel, async () => new Response(png.subarray(0, -12))),
    { reason: "image" });
  const webp = await sharp(png).webp().toBuffer();
  await assert.rejects(download(meta("shot.webp", 1), channel, async () => new Response(webp.subarray(0, -4))),
    { reason: "image" });
  await assert.rejects(download(file, channel, async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(jpeg); },
    pull(controller) { controller.error(new Error("private transport detail")); },
  }))), { reason: "download" });
  let cancelled = false;
  await assert.rejects(download(file, channel, async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(jpeg); controller.enqueue(Buffer.alloc(8 * MiB)); },
    cancel() { cancelled = true; },
  }))), { reason: "size" });
  assert.ok(cancelled);
  for (const name of ["doc.pdf", "notes.txt", "clip.mp4"]) {
    for (const size of [2, 4]) {
      await assert.rejects(download(meta(name, size), channel, async () => new Response(Buffer.from("abc")), true),
        { reason: "length" });
    }
  }
});

test("batch charges source bytes before resizing and keeps other valid files after overflow", async t => {
  const { files } = setup(t);
  const jpeg = await sharp(await image()).jpeg().toBuffer();
  // Valid JPEG comment segments make a large original with a tiny preview.
  const comment = Buffer.alloc(65536, 65);
  comment.set([0xff, 0xfe, 0xff, 0xfe]);
  const large = Buffer.concat([jpeg.subarray(0, 2), ...Array(64).fill(comment), jpeg.subarray(2)]);
  const photo = meta("photo.jpg", 1);
  const note = meta("note.txt", text.length, "123456789012345678");
  const small = meta("small.jpg", 8 * MiB, "323456789012345678");
  const intake = await files.receive([photo, photo, note, small], channel,
    async url => new Response(String(url) === note.url ? text : String(url) === small.url ? jpeg : large));
  assert.deepEqual(intake.issues.map(i => [i.index, i.reason]), [[2, "size"]]);
  assert.match(intake.prompt, /"index":1/);
  assert.match(intake.prompt, /"index":3/);
  assert.match(intake.prompt, /"index":4/);
});

test("video is opt-in, audio-only files stay unsupported and rejected files do not poison the batch", async t => {
  const { files, connect, client } = setup(t);
  await connect();
  assert.ok(!(await client.listTools()).tools.some(tool => tool.name === "inspect_video"));
  const png = await image();
  const video = meta("clip.mp4", 40);
  const shot = meta("screenshot.png", png.length);
  let gets = 0;
  const intake = await files.receive([video, meta("sound.wav", 100), shot, shot, shot], channel,
    async () => { gets++; return new Response(png); });
  assert.equal(gets, 2);
  assert.match(intake.prompt, /"index":3/);
  assert.deepEqual(intake.issues.map(i => i.reason), ["videoDisabled", "unsupported", "count"]);
  await assert.rejects(download({ ...video, size: 50 * MiB + 1 }, channel, async () => assert.fail(), true),
    { reason: "videoLimit" });
  await assert.rejects(files.prepare(["clip.mp4"], ""));
});

test("native access requires explicit opt-in, an inbound clip and a live token even for a stale tool session", async t => {
  const { files, connect, client, db, path, call } = setup(t, true, true);
  await connect();
  const token = "ebaa0371-2d0a-4e23-b8ac-e20bf62416f7";
  const data = Buffer.from("synthetic transport fixture");
  const insert = db.prepare("INSERT INTO media.files VALUES (?, ?, NULL, ?, ?, ?)");
  const expires = Date.now() + 3600000;
  const set = (type: string, job: string | null, end = expires) => {
    db.exec("DELETE FROM media.files");
    insert.run(token, job, type, data, end);
  };
  for (const type of ["image/jpeg", "text/plain", "video/quicktime"]) {
    set(type, null);
    assert.throws(() => files.openVideo(token));
  }
  set("video/webm", "outgoing");
  assert.throws(() => files.openVideo(token));
  set("video/webm", null, Date.now() - 1);
  assert.throws(() => files.openVideo(token));
  set("video/webm", null);
  assert.throws(() => files.openVideo("../" + token));
  const { path: source } = await call("open_video", { token });
  assert.equal(source, join(path, "..", "native-video", token + ".webm"));
  assert.deepEqual(readFileSync(source), data);
  assert.equal(files.openVideo(token).path, source);
  files.clean(Date.now() + 301000);
  assert.equal(existsSync(source), false);
  files.openVideo(token);
  db.prepare("UPDATE profile SET policy=?").run(JSON.stringify({ ...config, video: true }));
  assert.ok((await client.callTool({ name: "open_video", arguments: { token } })).isError);
  files.clean();
  assert.equal(existsSync(source), false);
});

// Explicit host test because the decoder must never run without isolation.
test("sandboxed 102-second video over real stdio: timed images, captions, audio, expiry and malformed input",
  { skip: process.env.TEST_ISOLATED_VIDEO !== "1" }, async t => {
    const { files, connect, call, client, db, path } = setup(t, true, true);
    await connect();
    const srt = path + ".srt";
    writeFileSync(srt, "1\n00:00:42,000 --> 00:00:47,000\nSynthetic cue\n\n");
    execFileSync("/usr/bin/ffmpeg", ["-v", "error", "-nostdin", "-f", "lavfi", "-i",
      "color=red:s=480x240:r=2:d=102", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-i", srt,
      "-vf", "drawbox=c=lime:t=fill:enable='gte(t,34)',drawbox=c=blue:t=fill:enable='gte(t,68)'",
      "-c:v", "libx264", "-threads", "1", "-g", "6", "-c:s", "mov_text", "-c:a", "aac",
      "-movflags", "+faststart", path + ".mp4"]);
    const clip = readFileSync(path + ".mp4");
    const png = await image();
    const file = meta("clip.mp4", clip.length, "543210987654321098");
    const intake = await files.receive([file, file, meta("shot.png", png.length)], channel,
      async url => new Response(String(url) === file.url ? new Uint8Array(clip) : png));
    assert.deepEqual(intake.issues.map(i => i.reason), ["videoLimit"]);
    const [item] = JSON.parse(intake.prompt.split("\n")[1]!);
    assert.ok(Math.abs(item.video.seconds - 102) < 1);
    assert.equal(item.video.audio, true);
    assert.ok(intake.prompt.length < 800);
    assert.match(intake.prompt, /Prefer open_video/);
    assert.doesNotMatch(intake.prompt, /native-video|fixture\.mp4|cdn\.discordapp/);
    const source = await call("open_video", { token: item.token });
    assert.deepEqual(readFileSync(source.path), clip);
    assert.throws(() => files.read(item.token, 0));
    const inspect = (view: string, seconds = 0) => call("inspect_video", { token: item.token, view, seconds });
    const sheet = await sharp(await inspect("overview")).metadata();
    assert.equal(sheet.width, 1280);
    for (const [i, seconds] of [5, 45, 94].entries()) {
      const pixels = await sharp(await inspect("frame", seconds)).raw().toBuffer();
      assert.ok(pixels[i]! > 200 && pixels[(i + 1) % 3]! < 30 && pixels[(i + 2) % 3]! < 30);
    }
    assert.match((await inspect("subtitles")).untrustedSubtitles, /Synthetic cue/);
    const audio = await client.callTool({ name: "inspect_video", arguments: { token: item.token, view: "audio" } });
    const block = (audio.content as { type: string; data: string }[])[0]!;
    assert.equal(block.type, "audio");
    assert.equal(Buffer.from(block.data, "base64").subarray(0, 4).toString(), "RIFF");
    await assert.rejects(files.inspect(item.token, "frame", 110, 0));
    const corrupt = await files.receive([meta("invalid.webm", 30)], channel, async () => new Response(Buffer.alloc(30)));
    assert.equal(corrupt.issues[0]?.reason, "videoInvalid");
    const sample = (duration: number) => {
      const dest = path + duration + ".webm";
      execFileSync("/usr/bin/ffmpeg", ["-v", "error", "-nostdin", "-f", "lavfi", "-i",
        "color=yellow:s=96x64:r=1:d=" + duration, "-c:v", "libvpx-vp9", "-threads", "1", dest]);
      const body = readFileSync(dest);
      return files.receive([meta("clip.webm", body.length)], channel, async () => new Response(new Uint8Array(body)));
    };
    assert.equal((await sample(181)).issues[0]?.reason, "videoLimit");
    const silent = await sample(6);
    assert.deepEqual(silent.issues, []);
    const webm = JSON.parse(silent.prompt.split("\n")[1]!)[0];
    assert.equal(webm.video.audio, false);
    await assert.rejects(files.inspect(webm.token, "audio", 0, 0));
    await assert.rejects(files.inspect(webm.token, "subtitles", 0, 0));
    assert.equal((await files.inspect(webm.token, "frame", 3, 0))[0]?.type, "image");
    files.clean(Date.now() + 3600001);
    assert.equal(existsSync(source.path), false);
    await assert.rejects(files.inspect(item.token, "frame", 0, 0));
    assert.equal(db.prepare("SELECT count(*) AS n FROM media.files").get()?.n, 1);
  });
