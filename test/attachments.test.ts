import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { linkSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

const channel = "112233445566778899";
const profile = { project: "test", bot: "bot", userId: "owner", dmChannelId: channel };
const config = policy({ COORDINATOR_QUIET_HOURS: "23-7", COORDINATOR_ATTACHMENTS: "true" });
const message = { id: "1", author: { id: "owner" }, content: "", type: 0, channel_id: channel };
const text = Buffer.from("first line\n" + "z".repeat(4100));
const image = () => sharp({ create: { width: 80, height: 32, channels: 3, background: "red" } }).png().toBuffer();
const meta = (filename: string, size: number, id = "221133445566778899") => ({
  id, filename, size, url: "https://cdn.discordapp.com/attachments/" + channel + "/" + id + "/file?ex=private",
});

function setup(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), "private-dm-"));
  const path = join(folder, "state.sqlite");
  const db = openStore(path, profile.project, profile, config);
  const files = new Attachments(db, path);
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
    assert.equal(inputs.length, 2);
    assert.match(replies.at(-1)!, /Nothing was forwarded/);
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
