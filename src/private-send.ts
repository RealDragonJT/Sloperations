import { Routes, type REST } from "discord.js";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { Discord } from "./discord.js";
import type { VoiceNote } from "./voice.js";

type Posted = { id: string; nonce?: string | number; author?: { id?: string }; flags?: number;
  attachments?: { filename?: string; size: number }[] };

// A native voice message made from bytes in memory. It takes no path, name or destination.
export function sendVoice(rest: Pick<REST, "post" | "get">, ownerChannel: string, bot: string, pause = 1000) {
  const route = Routes.channelMessages(ownerChannel);
  return async (id: string, note: VoiceNote) => {
    if (!/^\d{15,22}$/.test(id)) return false;
    const nonce = createHash("sha256").update(JSON.stringify([ownerChannel, "voice", id])).digest("hex").slice(0, 24);
    const name = "voice-" + nonce + ".ogg";
    let unclear = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // Discord returns the first message again when it has already seen this nonce.
        await rest.post(route, {
          body: { flags: 8192, nonce, enforce_nonce: true, allowed_mentions: { parse: [] },
            attachments: [{ id: "0", filename: name, duration_secs: note.seconds, waveform: note.waveform }] },
          files: [{ name, data: note.data, contentType: "audio/ogg" }],
        });
        return true;
      } catch (error) {
        const status = Number((error as { status?: number }).status);
        if (status >= 400 && status < 500 && status !== 408) {
          if (!unclear) return false;
          break;
        }
        unclear = true;
        await sleep(pause * 2 ** attempt);
      }
    }
    // Every receipt was lost. Look for the message before anything else is sent.
    let alike = false;
    for (let page = 0, after = id; page < 20; page++) {
      const posted = await rest.get(route, { query: new URLSearchParams({ after, limit: "100" }) }) as Posted[];
      for (const m of posted) {
        if (BigInt(m.id) > BigInt(after)) after = m.id;
        if (m.author?.id !== bot || !((m.flags ?? 0) & 8192)) continue;
        const file = m.attachments?.[0];
        if (m.nonce === nonce || file?.filename === name) return true;
        // Same length without this reply's name proves nothing either way.
        alike ||= file?.size === note.data.length;
      }
      if (posted.length < 100) {
        if (alike) break;
        return false;
      }
    }
    throw new Error("Unconfirmed voice reply");
  };
}

export function sendPrivate(rest: Pick<REST, "post">, ownerChannel: string): Discord["send"] {
  return async (channel, body, files) => {
    if (channel !== ownerChannel) throw new Error("Unexpected destination");
    const receipt = await rest.post(Routes.channelMessages(ownerChannel), { body, files }) as {
      id: string; channel_id: string; content: string; attachments?: { size: number }[];
    };
    if (files && (receipt.channel_id !== ownerChannel || receipt.attachments?.length !== files.length ||
        files.some((f, i) => receipt.attachments?.[i]?.size !== f.data.length))) throw new Error("Unconfirmed upload");
    return receipt;
  };
}
