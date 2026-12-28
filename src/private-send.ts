import { Routes, type REST } from "discord.js";
import type { Discord } from "./discord.js";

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
