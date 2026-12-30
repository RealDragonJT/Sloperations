import { ActionRowBuilder, MessageFlags, ModalBuilder, TextInputBuilder, TextInputStyle,
  type Interaction } from "discord.js";
import type { Bridge } from "./bridge.js";
import type { Coordinator } from "./coordinator.js";
import type { Target } from "./provision.js";

export async function onControl(event: Interaction, target: Target & { dmChannelId?: string }, bridge: Pick<Bridge, "interact">,
                                coordinator: Pick<Coordinator, "discuss">, send: (text: string) => Promise<void>) {
  const dm = event.guildId === null && !!target.dmChannelId && event.channelId === target.dmChannelId;
  if ((!dm && event.guildId !== target.guildId) || event.applicationId !== target.botId ||
      event.user.id !== target.ownerId || event.user.bot) return;
  if (!event.isButton() && !event.isStringSelectMenu() && !event.isModalSubmit()) return;
  const message = event.message;
  if (!message || message.author.id !== target.botId || message.webhookId) return;
  const parsed = /^sq:([0-9a-f]{24}):(custom|select|submit|discuss|pick-\d{1,2})$/.exec(event.customId);
  if (!parsed) return;
  const nonce = parsed[1]!;
  let action = parsed[2]!;
  if (dm && (event.isModalSubmit() || !(action.startsWith("pick-") || action === "select"))) return;
  let text: string | undefined;
  if (event.isModalSubmit()) {
    if (action !== "submit") return;
    text = event.fields.getTextInputValue("answer");
  } else if (event.isStringSelectMenu()) {
    if (action !== "select" || event.values.length !== 1 || !/^\d{1,2}$/.test(event.values[0]!)) return;
    action = "pick-" + event.values[0];
  } else if (action === "custom") {
    const input = new TextInputBuilder().setCustomId("answer").setLabel("Your answer")
      .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(2000);
    const modal = new ModalBuilder().setCustomId("sq:" + nonce + ":submit").setTitle("Answer in T3")
      .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
    await event.showModal(modal);
    return;
  } else if (action === "select" || action === "submit") return;

  await event.deferReply({ flags: MessageFlags.Ephemeral });
  const result = await bridge.interact({ nonce, channel: event.channelId!, message: message.id, action, text,
    dm: dm ? event.isStringSelectMenu() ? "select" : "button" : undefined })
    .catch(() => "uncertain" as const);
  if (typeof result === "object") {
    await event.editReply("I’ll DM you to discuss this. The question stays open.");
    await coordinator.discuss(event.id, result.question, async recommendation => {
      await send(recommendation.slice(0, 1700) + "\n\n[Return to the question](" + result.link + ")");
    }).catch(async () => {
      await event.editReply("I couldn’t start the discussion. The question is still open.");
    });
    return;
  }
  const responses = {
    accepted: "Answer sent to T3.",
    invalid: "That answer isn’t available. Check the question in T3.",
    closed: "Already resolved in T3.",
    ignored: "This control is no longer active.",
    denied: "T3 declined access. Please answer in T3.",
    changed: "The question changed. Please answer in T3.",
    uncertain: "I couldn’t confirm delivery. Check T3 before retrying.",
  };
  await event.editReply(responses[result]);
}
