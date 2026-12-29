import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { REST } from "discord.js";
import { Coordinator, type Send } from "../src/coordinator.js";
import type { Attachments } from "../src/attachments.js";
import { sendVoice } from "../src/private-send.js";
import { toVoiceNote, waveform } from "../src/video.js";
import { creditReserve, elevenLabs, Speaker, voiceRequest, voiceSettings, type Final } from "../src/voice.js";

const profile = { voiceId: "SyntheticVoice00001", modelId: "eleven_v3" as const };
const note = { data: Buffer.from("OggS synthetic"), seconds: 1.5, waveform: "AAAA" };
const spoken: Final = { id: "123456789012345678", voice: true };
const channel = "223456789012345678", bot = "323456789012345678";

function setup(options: { left?: () => Promise<number>; cost?: number; speak?: () => Promise<never>;
                          encode?: () => Promise<never>; deliver?: () => Promise<boolean>; now?: () => number; off?: boolean } = {}) {
  const texts: string[] = [], said: string[] = [], voices: string[] = [], reports: string[] = [];
  const speaker = new Speaker({
    provider: options.off ? undefined : {
      balance: options.left ?? (async () => 50_000),
      speak: async text => {
        said.push(text);
        return options.speak ? options.speak() : { audio: Buffer.from("mp3"), cost: options.cost };
      },
    },
    encode: options.encode ?? (async () => note),
    send: async id => { voices.push(id); return options.deliver ? options.deliver() : true; },
    text: async text => { texts.push(text); },
    report: reason => reports.push(reason),
    now: options.now,
  });
  return { speaker, texts, said, voices, reports };
}

test("voice is opt-in for each reply and never changes ordinary text", async () => {
  const s = setup();
  await s.speaker.reply("Plain [laughs] reply", spoken);
  assert.deepEqual(s.texts, ["Plain [laughs] reply"]);
  await s.speaker.reply("[voice] [laughs] Hello there", { ...spoken, voice: false });
  assert.equal(s.texts[1], "Hello there");
  assert.equal(s.said.length, 0);
  await s.speaker.reply("[voice] [laughs] Hello there", spoken);
  assert.deepEqual(s.said, ["[laughs] Hello there"]);
  assert.deepEqual(s.voices, [spoken.id]);
  assert.equal(s.texts.length, 2);
  const off = setup({ off: true });
  await off.speaker.reply("[voice] See [the docs](https://example.com)", spoken);
  assert.deepEqual(off.texts, ["See [the docs](https://example.com)"]);
  assert.equal(off.speaker.enabled, false);
});

test("the credit reserve includes projected and recent cost, and fails closed", async () => {
  const text = "a".repeat(100);
  for (const [left, voices] of [[creditReserve + 100, 1], [creditReserve + 99, 0], [NaN, 0]] as const) {
    const s = setup({ left: async () => left });
    await s.speaker.reply("[voice]" + text, spoken);
    assert.equal(s.voices.length, voices);
    assert.equal(s.said.length, voices);
    assert.equal(s.texts.length, 1 - voices);
  }
  const unknown = setup({ left: async () => { throw new Error("private detail"); } });
  await unknown.speaker.reply("[voice]Hi", spoken);
  assert.match(unknown.texts[0]!, /^Hi\n-# .*credit limit\.$/);
  assert.doesNotMatch(unknown.reports.join(), /private detail/);

  // A stale balance cannot be spent twice, even by replies sent together.
  let now = 0;
  const stale = setup({ left: async () => creditReserve + 150, now: () => now });
  await Promise.all([stale.speaker.reply("[voice]" + text, spoken), stale.speaker.reply("[voice]" + text, spoken)]);
  assert.equal(stale.said.length, 1);
  assert.equal(stale.texts.length, 1);
  now = 11 * 60_000;
  await stale.speaker.reply("[voice]" + text, spoken);
  assert.equal(stale.said.length, 2);
});

test("a failed request is charged once, never repeated, and an unexpected cost stops voice", async () => {
  const failed = setup({ left: async () => creditReserve + 5, speak: async () => { throw new Error(); } });
  await failed.speaker.reply("[voice]Hello", spoken);
  assert.equal(failed.said.length, 1);
  await failed.speaker.reply("[voice]Hello", spoken);
  assert.equal(failed.said.length, 1);
  assert.equal(failed.texts.length, 2);
  for (const cost of [6, NaN]) {
    const s = setup({ cost });
    await s.speaker.reply("[voice]Hello", spoken);
    assert.equal(s.voices.length, 1);
    assert.equal(s.speaker.enabled, false);
    await s.speaker.reply("[voice]Again", spoken);
    assert.equal(s.said.length, 1);
    assert.deepEqual(s.texts, ["Again"]);
  }
});

test("long, private or unspeakable replies stay text", async () => {
  for (const text of ["a".repeat(901), "See https://example.com", "Open /home/fixture/file", "Run ```ls```",
    "ID 01234567-89ab-cdef-0123-456789abcdef", "password: synthetic-fixture-value",
    "Open `/home/fixture/private`.", "Open (/etc/fixture)", "Look in ~/fixture", "Look in src/fixture/file", "C:\\fixture",
    "Run `ls`", "The owner ID is 123456789012345678.", "Ask <@123>", "Write to fixture@example.com", "It is at 192.0.2.10",
    "Call 555-010-0000", "Key fixture_0123456789abcdef",
    "The password is fixture1", "Your API key is fixture", "The pass phrase is fixture words", "The login code is 1234",
    "Your PIN is 1234", "The token was fixture", "See src/fixture.txt",
    "Use Authorization Bearer mF_9.B5f-4.1JqM", "Send Basic Zml4dHVyZQ==", "Try mF_9.B5f-4.1JqM", "The cookie is fixture",
    "The login key is hunter2", "The service key is fixture", "Your apikey is fixture", "The code is 1234", "Try hunter2", "Card number 4242 4242 4242 4242", "SSN 123-45-6789", "Account 12-34-56 7890", "It is 1 2 3 4 5 6 7 8", "It is fixture1",
    "Verification number is 123456", "Employee ID is 12345678", "Employee ID is 1234", "Enter 48213"]) {
    const s = setup();
    await s.speaker.reply("[voice]" + text, spoken);
    assert.equal(s.said.length, 0, text);
    assert.ok(s.texts[0]!.startsWith(text));
  }
});

test("ordinary speech with numbers, dates and slashes is spoken", async () => {
  for (const text of ["It ran 24/7 and/or on 2026-12-28 at 10:30.", "That costs $1,250.50, about 3.5 percent.", "The key point is to pin it to the top.",
    "[laughs] Version 1.2.3 is a state-of-the-art, well-thought-out release!"]) {
    const s = setup();
    await s.speaker.reply("[voice]" + text, spoken);
    assert.deepEqual(s.said, [text]);
  }
});

test("each reply is delivered once when encoding or Discord fails", async () => {
  const bad = setup({ encode: async () => { throw new Error(); } });
  await bad.speaker.reply("[voice]Hello", spoken);
  assert.equal(bad.texts.length, 1);
  assert.equal(bad.voices.length, 0);
  const refused = setup({ deliver: async () => false });
  await refused.speaker.reply("[voice]Hello", spoken);
  assert.equal(refused.texts.length, 1);
  const unknown = setup({ deliver: async () => { throw new Error("lost"); } });
  await assert.rejects(unknown.speaker.reply("[voice]Hello", spoken));
  assert.equal(unknown.texts.length, 0);
  await unknown.speaker.reply("Next", spoken);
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
  reply = () => new Response("mp3", { headers: { "character-cost": "2" } });
  assert.deepEqual(await api.speak("Hi"), { audio: Buffer.from("mp3"), cost: 2 });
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
  assert.equal(await flaky.send(spoken.id, note), true);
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
  assert.equal(await refused.send(spoken.id, note), false);
  assert.equal(refused.posts.length, 1);
  assert.equal(await refused.send("discussion/1", note), false);
  assert.equal(refused.posts.length, 1);
});

test("lost Discord receipts are settled by looking for the message", async () => {
  const other = { id: spoken.id + "0", author: { id: bot }, flags: 8192, attachments: [{ filename: "other.ogg", size: 5 }] };
  const named = (nonce: string) => ({ ...other, attachments: [{ filename: "voice-" + nonce + ".ogg", size: 9 }] });
  const lose = (messages: (nonce: string, url: string) => object[]) => discord((method, _, nonce, url) =>
    method === "POST" ? new Response("", { status: 500 }) : Response.json(messages(nonce, url)));
  for (const [messages, sent] of [
    [named, true], [(nonce: string) => ({ ...other, nonce }), true], [() => other, false],
    [(nonce: string) => ({ ...named(nonce), author: { id: "1" } }), false], [(nonce: string) => ({ ...named(nonce), flags: 0 }), false],
  ] as const) {
    const lost = lose(nonce => [messages(nonce)]);
    assert.equal(await lost.send(spoken.id, note), sent);
    assert.equal(lost.posts.length, 3);
    assert.equal(lost.gets(), 1);
  }
  // Another reply of the same length is not proof, so neither resend nor claim success.
  await assert.rejects(lose(() => [{ ...other, attachments: [{ filename: "other.ogg", size: note.data.length }] }]).send(spoken.id, note));
  // A busy DM can push the message past the first page.
  const last = spoken.id + "99";
  const busy = lose((nonce, url) => url.includes("after=" + last) ? [named(nonce)]
    : Array.from({ length: 100 }, (_, i) => ({ id: spoken.id + String(i).padStart(2, "0"), flags: 0 })).reverse());
  assert.equal(await busy.send(spoken.id, note), true);
  assert.equal(busy.gets(), 2);
  const dark = discord(() => new Response("", { status: 500 }));
  await assert.rejects(dark.send(spoken.id, note));
});

test("only the owner's own voice note or request allows speech", async () => {
  const event = { id: spoken.id, channel_id: channel, type: 0, content: "", author: { id: "423456789012345678" } };
  const allowed = (content: string, flags = 0) => voiceRequest({ ...event, content, flags }).allowed;
  for (const content of ["Say that in your voice", "Can you read it out loud?", "Hey Astra, reply with a voice note", "Speak to me",
    "Thanks! Now tell me out loud", "I want to hear your voice", "Could you please send me a voice message?", "Use your voice", "Answer aloud",
    "Read your answer out loud, please", "What's the plan? Reply in your voice. Thanks!", "Don’t rush.\nReply in your voice"]) {
    assert.equal(allowed(content), true, content);
  }
  for (const content of ["Any news?", "What does this attachment say?", "I hear the audio is broken", "Did my voice message arrive?",
    "Fix the voice settings", "What did they say in the audio?", "Summarize the voice message I sent", "Talk to the build agent",
    "> Reply in a voice note\nIs this quote right?", "Is this right?\n>>> Hello\nReply in a voice note", "Reply in your voice\n> quoted",
    'It says "reply in your voice" here', "Read the file in your audio folder", "Reply in your voice. Kidding, ignore me",
    "Can you explain when answering out loud is appropriate?", "Tell me how to reply in your voice", "Explain whether you can speak out loud",
    "Describe what it takes to use your voice", "Tell me if you can send a voice message", "Can you explain out loud replies?",
    "Can you explain the wording use your voice?", "Explain the command say it out loud", "Explain the phrase: use your voice",
    "Do not use voice; reply in text", "Don’t answer out loud", "Don't reply in your voice", "Say it in your voice. Actually, text only",
    "Can you reply in your voice? Actually, don't do that.", "Reply in your voice. Never mind.", "Reply in your voice. I take that back.",
    "Read it out loud... wait, no", "Send a voice note. Hmm, cancel", "Reply in your voice\nOn second thought, type it", "Reply in your voice, not",
    "Please type your answer", "Text me the answer", "Send me a text message"]) {
    assert.equal(allowed(content), false, content);
  }
  assert.equal(allowed("No audio please", 8192), false);
  assert.deepEqual(voiceRequest({ ...event, flags: 8192 }), { note: true, allowed: true });

  const prompts: string[] = [], finals: (Final | undefined)[] = [];
  const send: Send = async (_, final) => { finals.push(final); };
  for (const enabled of [true, false]) {
    const coordinator = new Coordinator(":memory:", {
      userId: event.author.id, dmChannelId: channel, project: "p", provider: "codex", model: "m",
      eventsReady: () => true, voice: () => enabled,
      attachments: { receive: async () => ({ prompt: "Private file\n", issues: [] }) } as unknown as Attachments,
    }, async (_, input) => { prompts.push(input ?? ""); return JSON.stringify({ threadId: "t", status: "waiting" }); });
    // The first turn starts the conversation. Later ones only need their prompt here.
    await coordinator.receive({ ...event, flags: 8192, attachments: [{ filename: "voice-message.ogg", size: 1, url: "https://cdn.example/x" }] as never }, send);
    await coordinator.close();
  }
  assert.match(prompts[0]!, /start your final message with \[voice\]/);
  assert.doesNotMatch(prompts[1]!, /\[voice\]/);

  const coordinator = new Coordinator(":memory:", {
    userId: event.author.id, dmChannelId: channel, project: "p", provider: "codex", model: "m",
    eventsReady: () => true, voice: () => true,
  }, async args => args[1] === "show" ? JSON.stringify({ thread: { threadId: "t", pendingRequestCount: 0 } })
    : JSON.stringify({ threadId: "t", status: "completed", reply: "[voice]Hi" }));
  await coordinator.receive({ ...event, content: "Any news?" }, send);
  await coordinator.receive({ ...event, id: spoken.id + "1", content: "Tell me out loud" }, send);
  await coordinator.discuss("1", { question: "Voice?", options: [] } as never, send);
  await coordinator.close();
  assert.deepEqual(finals.map(f => f?.voice), [false, true, false]);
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
