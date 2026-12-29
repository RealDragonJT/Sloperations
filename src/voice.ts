import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Message } from "./discord.js";
import { invalidText, sensitive } from "./media.js";

export type VoiceNote = { data: Buffer; seconds: number; waveform: string };
export type Final = { id: string; voice: boolean };
type Reason = "credits" | "length" | "content" | "service" | "encoding" | "Discord";

// Plan credits that a reply may never touch, and the ceiling for one reply.
export const creditReserve = 10_000;
const longest = 900;
// v3 costs at most one credit per character. API requests can cost less.
const creditsPerCharacter = 1;
const settling = 10 * 60_000;

const marker = /^\s*\[voice\]\s*/i;
const direction = /\[[a-z][a-z ,'’-]{0,40}\](?!\()\s*/gi;
// Links, code, credentials, mentions, paths, email, IP addresses, phone numbers, IDs and tokens.
const unspoken = new RegExp([
  /\w:\/\/|t3-thread:|\bwww\./, /`|<[@#:\/]/, /(?<!\w)~?\/\w|[a-z]:\\|\\\\|\w\/[\w.-]+\/|\w\/[\w-]*\.\w/,
  // Any talk of credentials. A plain sentence can hold one without looking like it.
  /pass[ _-]?(?:word|code|phrase|key)|\bpwd\b|credential|\bsecrets?\b|\btokens?\b|\bseed phrase/,
  // Every key except in phrases such as "the key point".
  /(?:\b|_|(?:api|login|access|private|service))keys?\b(?! (?:points?|parts?|things?|takeaways?|ideas?|changes?|differences?|reasons?|questions?|steps?)\b)/,
  /\bcodes? (?:is|are|was|were)\b|\blog-?ins? (?:is|are|was|were)\b|\b(?:user ?name|pass) (?:is|are|was)\b/,
  /\b(?:log-?in|security|recovery|backup|verification|auth\w*|one[ -]time|2fa|mfa|access|pairing)[ _-]?(?:codes?|pin)\b|\bpin (?:is|code|number)\b|\botp\b/,
  /\bbearer\b|\bbasic [a-z\d+\/=]{6,}|\bauthorization\b|\bcookies?\b|\bsession[ _-]?id\b/,
  // Letters mixed with digits, beyond short terms such as mp3 or 10am.
  /\b(?=\w*\d)(?=\w*[a-z])\w{6,}/,
  /(?=[\w.-]*[a-z])(?=[\w.-]*\d)(?=[\w-]*[._])[\w.-]{10,}/,
  /\S@[\w-]+\.\w/, /\b\d{1,3}(?:\.\d{1,3}){3}\b/, /\b\d{3}\)?[ .-]\d{3}[ .-]\d{4}\b/,
  // Card, account and other numbers in groups, but not dates.
  /(?<![\w-])(?!\d{4}-\d\d-\d\d\b)\d{2,}(?:[ -]\d{2,}){2,}/, /(?:\d[ -]){6,}\d/,
  /\d{5}/, /\b(?:ids?|numbers?|accounts?|cards?|ssn|extension)\b[^.!?]{0,20}\d/, /\b[0-9a-f]{8}-[0-9a-f]{4}-/, /(?=[\w-]*\d)[\w-]{20,}/,
].map(part => part.source).join("|"), "i");

const isVoiceNote = (event: Message) => ((event.flags ?? 0) & 8192) !== 0;

// The only typed requests that count. A whole sentence must match, so talking about voice never does.
const command = new RegExp("^" +
  String.raw`(?:(?:hey|hi|ok|okay|yes|yeah|sure|please|just|now|then|and|so|also|but|actually|astra|can you|could you|will you|would you|i want you to|i'd like you to)[\s,]+)*(?:` + [
  String.raw`(?:reply|answer|respond|speak|(?:say|read|explain|summari[sz]e) (?:it|that|this|your (?:answer|reply))|tell me|answer me|talk to me|read me (?:it|that|this))(?: to me)? (?:out loud|aloud|by voice|(?:in|with|using) (?:your|a)(?: own)? voice|(?:with|in|as) an? (?:voice|audio) (?:note|message|reply))`,
  String.raw`send(?: me)? an? (?:voice|audio) (?:note|message|reply)`,
  String.raw`use your(?: own)? voice`,
  String.raw`(?:speak|talk|sing) to me`,
  String.raw`(?:let me|can i|could i|i want to|i wanna|i'd like to) hear (?:you|your voice)`,
].join("|") + String.raw`)(?:[\s,]+(?:please|now|thanks|thank you|instead|this time|astra))*$`, "i");

// Only the owner's own words count, never a file, a quote or the model. The request must come last,
// so anything after it keeps the reply as text.
export function voiceRequest(event: Message) {
  const own = event.content.replaceAll("’", "'").replace(/^\s*>>>[^]*/m, "\n…\n").replace(/^\s*>.*$/gm, "\n…\n")
    .replace(/```[^]*?(?:```|$)|`[^`]*`|"[^"]*"|“[^”]*”/g, " … ");
  const said = own.split(/[.!?;\n]+/).map(sentence => sentence.trim())
    .filter(sentence => sentence && !/^(?:thanks|thank you|please|cheers)$/i.test(sentence));
  // Discord voice notes carry no text.
  const note = isVoiceNote(event) && !own.trim();
  return { note, allowed: note || command.test(said.at(-1) ?? "") };
}

export class VoiceError extends Error {
  constructor(readonly reason: Reason) { super("Voice reply unavailable: " + reason); }
}

const profile = z.strictObject({
  voiceId: z.string().regex(/^[a-zA-Z0-9]{10,40}$/),
  // The credit ceiling above holds for this model only.
  modelId: z.literal("eleven_v3"),
  settings: z.strictObject({
    stability: z.number().min(0).max(1).optional(),
    similarity_boost: z.number().min(0).max(1).optional(),
    style: z.number().min(0).max(1).optional(),
    speed: z.number().min(0.7).max(1.2).optional(),
    use_speaker_boost: z.boolean().optional(),
  }).optional(),
});
export type VoiceProfile = z.infer<typeof profile>;

export function voiceSettings(env: NodeJS.ProcessEnv) {
  if (env.COORDINATOR_VOICE !== "true") return undefined;
  if (!env.ELEVENLABS_KEY_FILE || !env.VOICE_PROFILE_FILE) throw new Error("Missing voice settings");
  const key = readFileSync(env.ELEVENLABS_KEY_FILE, "utf8").trim();
  if (!/^[\x21-\x7e]{16,256}$/.test(key)) throw new Error("Invalid voice key");
  return { key, profile: profile.parse(JSON.parse(readFileSync(env.VOICE_PROFILE_FILE, "utf8"))) };
}

async function capped(response: Response, bytes: number) {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > bytes) throw new VoiceError("service");
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

// Two fixed endpoints. Response bodies and errors can hold account details, so never log them.
export function elevenLabs({ key, profile }: { key: string; profile: VoiceProfile }, request = fetch) {
  const call = (path: string, timeout: number, init: RequestInit = {}) =>
    request("https://api.elevenlabs.io/v1/" + path, { ...init, redirect: "error", credentials: "omit",
      signal: AbortSignal.timeout(timeout), headers: { "xi-api-key": key, "content-type": "application/json" } });
  return {
    // Remaining plan credits. Usage-based extensions are never counted as available.
    async balance() {
      const response = await call("user/subscription", 10_000);
      if (response.status !== 200) throw new VoiceError("credits");
      const data = JSON.parse((await capped(response, 262_144)).toString()) as Record<string, unknown>;
      const { character_count: used, character_limit: limit, status } = data;
      if (!Number.isSafeInteger(used) || !Number.isSafeInteger(limit) || Number(used) < 0 || Number(limit) <= 0 ||
          !["active", "trialing", "free"].includes(String(status))) throw new VoiceError("credits");
      return Number(limit) - Number(used);
    },
    async speak(text: string) {
      const response = await call("text-to-speech/" + profile.voiceId + "?output_format=mp3_44100_128", 60_000, {
        method: "POST",
        body: JSON.stringify({ text, model_id: profile.modelId, ...(profile.settings ? { voice_settings: profile.settings } : {}) }),
      });
      if (response.status !== 200) throw new VoiceError("service");
      const cost = response.headers.get("character-cost");
      return { audio: await capped(response, 8 * 1024 * 1024), cost: cost === null ? undefined : Number(cost) };
    },
  };
}

type Parts = {
  provider?: ReturnType<typeof elevenLabs>;
  encode: (audio: Buffer) => Promise<VoiceNote>;
  // True once Discord has the message, false only when it certainly does not.
  send: (id: string, note: VoiceNote) => Promise<boolean>;
  text: (text: string) => Promise<void>;
  report?: (reason: string) => void;
  now?: () => number;
};

// Delivers a final reply once, as speech or as text.
export class Speaker {
  private spent: { at: number; cost: number }[] = [];
  private stopped = false;
  private turn = Promise.resolve();

  constructor(private parts: Parts) {}

  get enabled() { return !!this.parts.provider && !this.stopped; }

  async reply(content: string, final: Final) {
    if (!marker.test(content)) return this.parts.text(content);
    const spoken = content.replace(marker, "").trim();
    const plain = spoken.replace(direction, "").trim() || spoken;
    if (!plain) throw new Error("No coordinator reply");
    if (!this.enabled || !final.voice) return this.parts.text(plain);
    // One at a time, so two replies cannot both claim the same credits.
    const speech = this.turn.then(() => this.speak(spoken));
    this.turn = speech.then(() => {}, () => {});
    let reason: Reason = "Discord";
    try {
      const note = await speech;
      // An unknown outcome rejects here. Sending text as well could repeat the reply.
      if (await this.parts.send(final.id, note)) return;
    } catch (error) {
      if (!(error instanceof VoiceError)) throw error;
      reason = error.reason;
    }
    this.parts.report?.("Voice reply sent as text: " + reason);
    const note = "\n-# Sent as text. Voice unavailable: " + (reason === "credits" ? "credit limit"
      : reason === "length" ? "too long" : reason === "content" ? "has links, code or private details" : "service problem") + ".";
    return this.parts.text(plain.length + note.length <= 2000 ? plain + note : plain);
  }

  private async speak(text: string) {
    if (text.length > longest) throw new VoiceError("length");
    if (invalidText.test(text) || sensitive(text) || unspoken.test(text)) throw new VoiceError("content");
    const provider = this.parts.provider!, now = this.parts.now ?? Date.now;
    const cost = text.length * creditsPerCharacter;
    const left = await provider.balance().catch(() => { throw new VoiceError("credits"); });
    // The provider can report usage late. Count recent replies again until it settles.
    this.spent = this.spent.filter(s => s.at > now() - settling);
    const recent = this.spent.reduce((sum, s) => sum + s.cost, 0);
    if (this.stopped || !(left - recent - cost >= creditReserve)) throw new VoiceError("credits");
    // Claim first and never retry. A failed request may still have been charged.
    this.spent.push({ at: now(), cost });
    const made = await provider.speak(text).catch(() => { throw new VoiceError("service"); });
    if (made.cost !== undefined && !(made.cost <= cost)) {
      this.stopped = true;
      this.parts.report?.("Voice replies stopped. A request cost more than expected.");
    }
    return this.parts.encode(made.audio).catch(() => { throw new VoiceError("encoding"); });
  }
}
