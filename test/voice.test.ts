import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { REST } from "discord.js";
import { Coordinator, type Send } from "../src/coordinator.js";
import { sendVoice } from "../src/private-send.js";
import { toVoiceNote, waveform } from "../src/video.js";
import { elevenLabs, lowCredits, Speaker, voiceSettings } from "../src/voice.js";

const profile = { voiceId: "SyntheticVoice00001", modelId: "eleven_v3" as const };
const note = { data: Buffer.from("OggS synthetic"), seconds: 1.5, waveform: "AAAA" };
const dm = "123456789012345678";
const channel = "223456789012345678", bot = "323456789012345678";

function setup(options: { left?: () => Promise<number>; speak?: () => Promise<Buffer<ArrayBuffer>>;
                          encode?: () => Promise<never>; deliver?: () => Promise<boolean>; off?: boolean } = {}) {
  const texts: string[] = [], said: string[] = [], voices: string[] = [], reports: string[] = [];
  const speaker = new Speaker({
    provider: options.off ? undefined : {
      balance: options.left ?? (async () => 50_000),
      speak: async text => {
        said.push(text);
        return options.speak ? options.speak() : Buffer.from("mp3");
      },
    },
    encode: options.encode ?? (async () => note),
    send: async id => { voices.push(id); return options.deliver ? options.deliver() : true; },
    text: async text => { texts.push(text); },
    report: reason => reports.push(reason),
  });
  return { speaker, texts, said, voices, reports };
}

test("the coordinator chooses voice per reply and it never changes ordinary text", async () => {
  const s = setup();
  await s.speaker.reply("Plain [laughs] reply", dm);
  assert.deepEqual(s.texts, ["Plain [laughs] reply"]);
  await s.speaker.reply("[voice] [laughs] Hello there", "discussion/1");
  assert.equal(s.texts[1], "Hello there");
  assert.equal(s.said.length, 0);
  await s.speaker.reply("[voice] [laughs] Hello there", dm);
  assert.deepEqual(s.said, ["[laughs] Hello there"]);
  assert.deepEqual(s.voices, [dm]);
  assert.equal(s.texts.length, 2);
  const off = setup({ off: true });
  await off.speaker.reply("[voice] See [the docs](https://example.com)", dm);
  assert.deepEqual(off.texts, ["See [the docs](https://example.com)"]);
  assert.equal(off.speaker.enabled, false);
});

test("low or unknown credits send text, and voice returns once the balance does", async () => {
  let left: () => Promise<number> = async () => lowCredits;
  const s = setup({ left: () => left() });
  for (const balance of [async () => lowCredits, async () => NaN, async () => { throw new Error("private detail"); }]) {
    left = balance;
    await s.speaker.reply("[voice]Hi", dm);
    assert.match(s.texts.at(-1)!, /^Hi\n-# .*credit limit\.$/);
  }
  assert.equal(s.texts.length, 3);
  assert.equal(s.said.length, 0);
  assert.doesNotMatch(s.reports.join(), /private detail/);
  // Nothing latches, and one long reply may dip below the mark.
  left = async () => lowCredits + 1;
  for (let i = 0; i < 3; i++) await s.speaker.reply("[voice]" + "a".repeat(2000), dm);
  assert.equal(s.voices.length, 3);
  assert.equal(s.texts.length, 3);
});

test("a failed request is never repeated and doesn't stop later replies", async () => {
  let fail = true;
  const s = setup({ speak: async () => { if (fail) throw new Error(); return Buffer.from("mp3"); } });
  await s.speaker.reply("[voice]Hello", dm);
  assert.equal(s.said.length, 1);
  assert.equal(s.texts.length, 1);
  fail = false;
  await s.speaker.reply("[voice]Hello", dm);
  assert.equal(s.voices.length, 1);
});

test("replies that overlap are spoken one at a time and in order", async () => {
  let active = 0, most = 0;
  const waits = [20, 0];
  const s = setup({ speak: async () => {
    most = Math.max(most, ++active);
    await new Promise(done => setTimeout(done, waits.shift()));
    active--;
    return Buffer.from("mp3");
  } });
  const second = "223456789012345679";
  await Promise.all([s.speaker.reply("[voice]First", dm), s.speaker.reply("[voice]Second", second)]);
  assert.equal(most, 1);
  assert.deepEqual(s.voices, [dm, second]);
});

test("long replies and likely secrets stay text", async () => {
  for (const text of ["a".repeat(2001), "password: synthetic-fixture-value", "Authorization: Bearer fixture"]) {
    const s = setup();
    await s.speaker.reply("[voice]" + text, dm);
    assert.equal(s.said.length, 0, text);
    assert.ok(s.texts[0]!.startsWith(text));
  }
});

test("each reply is delivered once when encoding or Discord fails", async () => {
  const bad = setup({ encode: async () => { throw new Error(); } });
  await bad.speaker.reply("[voice]Hello", dm);
  assert.equal(bad.texts.length, 1);
  assert.equal(bad.voices.length, 0);
  const refused = setup({ deliver: async () => false });
  await refused.speaker.reply("[voice]Hello", dm);
  assert.equal(refused.texts.length, 1);
  const unknown = setup({ deliver: async () => { throw new Error("lost"); } });
  await assert.rejects(unknown.speaker.reply("[voice]Hello", dm));
  assert.equal(unknown.texts.length, 0);
  await unknown.speaker.reply("Next", dm);
  assert.deepEqual(unknown.texts, ["Next"]);
});

test("ElevenLabs calls are fixed, bounded and strict about balance", async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  let reply = () => Response.json({});
  const api = elevenLabs({ key: "synthetic-key-000000", profile }, (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return reply();
  }) as typeof fetch);
  const good = { character_count: 1000, character_limit: 30_000, status: "active", max_credit_limit_extension: "unlimited" };
  reply = () => Response.json(good);
  assert.equal(await api.balance(), 29_000);
  for (const change of [{ character_count: undefined }, { character_count: "1" }, { character_count: -1 },
    { character_limit: 1.5 }, { character_limit: null }, { status: "past_due" }, { status: undefined }]) {
    reply = () => Response.json({ ...good, ...change });
    await assert.rejects(api.balance());
  }
  reply = () => new Response("private", { status: 401 });
  await assert.rejects(api.balance(), error => !/private/.test(String(error)));
  await assert.rejects(api.speak("Hi"), error => !/private/.test(String(error)));
  // The reported charge never matters, however odd it looks.
  reply = () => new Response("mp3", { headers: { "character-cost": "9999, x" } });
  assert.deepEqual(await api.speak("Hi"), Buffer.from("mp3"));
  reply = () => new Response(Buffer.alloc(8 * 1024 * 1024 + 1));
  await assert.rejects(api.speak("Hi"));
  const last = calls.at(-1)!;
  assert.equal(last.url, "https://api.elevenlabs.io/v1/text-to-speech/SyntheticVoice00001?output_format=mp3_44100_128");
  assert.deepEqual(JSON.parse(String(last.init.body)), { text: "Hi", model_id: "eleven_v3" });
  assert.ok(calls.every(c => c.init.redirect === "error" && c.init.signal));
});

test("voice settings are off by default and validated", () => {
  assert.equal(voiceSettings({}), undefined);
  assert.throws(() => voiceSettings({ COORDINATOR_VOICE: "true" }));
  const dir = mkdtempSync(join(tmpdir(), "voice-"));
  try {
    const env = { COORDINATOR_VOICE: "true", ELEVENLABS_KEY_FILE: join(dir, "key"), VOICE_PROFILE_FILE: join(dir, "profile") };
    writeFileSync(env.ELEVENLABS_KEY_FILE, "synthetic-key-000000\n");
    writeFileSync(env.VOICE_PROFILE_FILE, JSON.stringify(profile));
    assert.deepEqual(voiceSettings(env), { key: "synthetic-key-000000", profile });
    for (const bad of [{ ...profile, voiceId: "../user" }, { ...profile, modelId: "other" }, { ...profile, extra: 1 }]) {
      writeFileSync(env.VOICE_PROFILE_FILE, JSON.stringify(bad));
      assert.throws(() => voiceSettings(env));
    }
  } finally { rmSync(dir, { recursive: true }); }
});

type Reply = Awaited<ReturnType<REST["options"]["makeRequest"]>>;
function discord(answer: (method: string, count: number, nonce: string, url: string) => Response) {
  const posts: { payload: Record<string, any>; file: File }[] = [];
  let gets = 0;
  const rest = new REST({ retries: 0, makeRequest: async (url, init) => {
    assert.ok(url.includes("/channels/" + channel + "/messages"));
    if (init.method === "POST") {
      const form = await new Response(init.body as BodyInit).formData();
      posts.push({ payload: JSON.parse(String(form.get("payload_json"))), file: form.get("files[0]") as File });
    } else gets++;
    return answer(String(init.method), posts.length, posts[0]!.payload.nonce, url) as unknown as Reply;
  } }).setToken("fixture");
  return { send: sendVoice(rest, channel, bot, 0), posts, gets: () => gets };
}

test("a voice message is native, pinned to the owner DM and repeated only with its nonce", async () => {
  const flaky = discord((_, count) => count < 3 ? new Response("", { status: 502 }) : Response.json({ id: "1" }));
  assert.equal(await flaky.send(dm, note), true);
  assert.equal(flaky.posts.length, 3);
  const { payload, file } = flaky.posts[0]!;
  assert.equal(payload.flags, 8192);
  assert.equal(payload.content, undefined);
  assert.equal(payload.enforce_nonce, true);
  assert.deepEqual(payload.attachments, [{ id: "0", filename: "voice-" + payload.nonce + ".ogg", duration_secs: 1.5, waveform: "AAAA" }]);
  assert.equal(new Set(flaky.posts.map(p => p.payload.nonce)).size, 1);
  assert.equal(file.type, "audio/ogg");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), note.data);

  const refused = discord(() => Response.json({ message: "no", code: 50000 }, { status: 403 }));
  assert.equal(await refused.send(dm, note), false);
  assert.equal(refused.posts.length, 1);
  assert.equal(await refused.send("discussion/1", note), false);
  assert.equal(refused.posts.length, 1);
});

test("lost Discord receipts are settled by looking for the message", async () => {
  const other = { id: dm + "0", author: { id: bot }, flags: 8192, attachments: [{ filename: "other.ogg", size: 5 }] };
  const named = (nonce: string) => ({ ...other, attachments: [{ filename: "voice-" + nonce + ".ogg", size: 9 }] });
  const lose = (messages: (nonce: string, url: string) => object[]) => discord((method, _, nonce, url) =>
    method === "POST" ? new Response("", { status: 500 }) : Response.json(messages(nonce, url)));
  for (const [messages, sent] of [
    [named, true], [(nonce: string) => ({ ...other, nonce }), true], [() => other, false],
    [(nonce: string) => ({ ...named(nonce), author: { id: "1" } }), false], [(nonce: string) => ({ ...named(nonce), flags: 0 }), false],
  ] as const) {
    const lost = lose(nonce => [messages(nonce)]);
    assert.equal(await lost.send(dm, note), sent);
    assert.equal(lost.posts.length, 3);
    assert.equal(lost.gets(), 1);
  }
  // Another reply of the same length is not proof, so neither resend nor claim success.
  await assert.rejects(lose(() => [{ ...other, attachments: [{ filename: "other.ogg", size: note.data.length }] }]).send(dm, note));
  // A busy DM can push the message past the first page.
  const last = dm + "99";
  const busy = lose((nonce, url) => url.includes("after=" + last) ? [named(nonce)]
    : Array.from({ length: 100 }, (_, i) => ({ id: dm + String(i).padStart(2, "0"), flags: 0 })).reverse());
  assert.equal(await busy.send(dm, note), true);
  assert.equal(busy.gets(), 2);
  const dark = discord(() => new Response("", { status: 500 }));
  await assert.rejects(dark.send(dm, note));
});

test("the coordinator marks finished replies only, never notices", async () => {
  const event = { id: dm, channel_id: channel, type: 0, content: "Any news?", author: { id: "423456789012345678" } };
  const ids: (string | undefined)[] = [];
  const send: Send = async (_, id) => { ids.push(id); };
  let ready = false;
  const coordinator = new Coordinator(":memory:", {
    userId: event.author.id, dmChannelId: channel, project: "p", provider: "codex", model: "m", eventsReady: () => ready,
  }, async args => args[1] === "show" ? JSON.stringify({ thread: { threadId: "t", pendingRequestCount: 0 } })
    : JSON.stringify({ threadId: "t", status: "completed", reply: "[voice]Hi" }));
  await coordinator.receive(event, send);
  ready = true;
  await coordinator.receive(event, send);
  await coordinator.discuss("1", { question: "Voice?", options: [] } as never, send);
  await coordinator.close();
  assert.deepEqual(ids, [undefined, dm, "discussion/1"]);
});

function tone(seconds: number) {
  const rate = 8000, wav = Buffer.alloc(44 + rate * seconds * 2);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < rate * seconds; i++) wav.writeInt16LE(Math.round(Math.sin(i * 0.35) * 12_000 * (i / (rate * seconds))), 44 + i * 2);
  return wav;
}

test("waveforms follow loudness", () => {
  const levels = Buffer.from(waveform(tone(3).subarray(44), 30), "base64");
  assert.equal(levels.length, 30);
  assert.equal(levels[29], 255);
  assert.ok(levels[0]! < 20 && levels[15]! > levels[5]!);
  assert.deepEqual([...Buffer.from(waveform(Buffer.alloc(200), 4), "base64")], [0, 0, 0, 0]);
});

test("generated speech becomes a Discord voice note in the sandbox", { skip: !process.env.TEST_ISOLATED_VIDEO }, async () => {
  const made = await toVoiceNote(tone(60));
  assert.equal(made.data.toString("latin1", 0, 4), "OggS");
  assert.ok(made.data.includes("OpusHead"));
  assert.ok(Math.abs(made.seconds - 60) < 0.1);
  assert.equal(Buffer.from(made.waveform, "base64").length, 256);
  assert.ok(made.data.length < 400_000);
  await assert.rejects(toVoiceNote(Buffer.from("not audio")));
  await assert.rejects(toVoiceNote(tone(181)));
});
