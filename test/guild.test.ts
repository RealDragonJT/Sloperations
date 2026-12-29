import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Coordinator } from "../src/coordinator.js";
import { Guild, instruction, type GuildEvent, type Reply, type Tools, type Turn } from "../src/guild.js";

// Everything here is invented. No network, Discord client, model or credential.
const guildId = "900000000000000001";
const lobby = "910000000000000001";
const other = "910000000000000002";
const astra = { id: "920000000000000001", username: "astra", bot: true };
const beta = { id: "920000000000000002", username: "beta", bot: true };
const owner = { id: "930000000000000001", username: "owner" };
const guest = { id: "930000000000000002", username: "guest" };

let next = 0;
function event(author: GuildEvent["author"], content: string, extra: Partial<GuildEvent> = {}): GuildEvent {
  const parent = extra.referenced_message;
  return { id: String(940000000000000000n + BigInt(++next)), guild_id: guildId, channel_id: lobby, author, content,
    type: parent ? 19 : 0, ...(parent ? { message_reference: { message_id: parent.id } } : {}), ...extra };
}

function joinRoom(answer: (turn: Turn, tools: Tools) => string | Promise<string>) {
  const turns: Turn[] = [];
  const sent: { channel: string; reply: Reply; echo: GuildEvent }[] = [];
  const guild = new Guild({ botId: astra.id, guildId, channels: [lobby, other] },
    async (turn, tools) => { turns.push(turn); return answer(turn, tools); },
    async (channel, reply) => {
      const echo = event(astra, reply.content, { channel_id: channel });
      sent.push({ channel, reply, echo });
      return echo;
    });
  return { guild, turns, sent };
}

test("Astra can answer people and bots or stay silent with no_reply", async () => {
  const { guild, turns, sent } = joinRoom((turn, tools) => {
    if (turn.current.text.includes("lunch")) { tools.no_reply(); return "Text that must not be posted"; }
    return "Answer for " + turn.current.speaker.id;
  });
  const lunch = event(guest, "anyone want lunch?");
  assert.equal(await guild.receive(lunch), "silent");
  assert.equal(await guild.receive(lunch), "ignored", "silence is not retried");
  assert.deepEqual([turns.length, sent.length], [1, 0]);

  assert.equal(await guild.receive(event(guest, "<@" + astra.id + "> is the build ok?")), "replied");
  for (let i = 0; i < 5; i++) assert.equal(await guild.receive(event(beta, "Point " + i)), "replied");
  assert.equal(sent.length, 6, "a bot is an ordinary participant");
  assert.equal(await guild.receive(sent[5]!.echo), "ignored", "Astra does not answer itself");
  assert.equal(turns[0]!.instruction, instruction);
  assert.equal(turns.length, 7);
});

test("each reply goes to the right message and speakers are identified by ID", async () => {
  const { guild, turns, sent } = joinRoom(turn => "For " + turn.current.speaker.id + " @everyone");
  const first = event(owner, "one", { member: { nick: "Dragon" } });
  const copycat = event(guest, "two", { member: { nick: "Dragon" }, referenced_message: event(beta, "Earlier remark") });
  const elsewhere = event(beta, "three", { channel_id: other });
  assert.deepEqual(await Promise.all([first, first, copycat, elsewhere].map(e => guild.receive(e))),
    ["replied", "ignored", "replied", "replied"]);
  assert.deepEqual(sent.map(s => [s.channel, s.reply.message_reference.message_id, s.reply.content.split(" ")[1]]).sort(),
    [[lobby, first.id, owner.id], [lobby, copycat.id, guest.id], [other, elsewhere.id, beta.id]]);
  assert.ok(sent.every(s => s.reply.allowed_mentions.parse.length === 0));

  const turn = turns.find(t => t.current.id === copycat.id)!;
  assert.deepEqual(turn.current.speaker, { id: guest.id, name: "Dragon", kind: "human" });
  assert.deepEqual(turn.parent?.speaker, { id: beta.id, name: "beta", kind: "bot" });
  assert.deepEqual(turn.recent.map(l => [l.speaker.id, l.speaker.kind]), [[owner.id, "human"], [astra.id, "you"]]);
  assert.deepEqual(turns.find(t => t.current.id === elsewhere.id)!.recent, [], "channels do not share context");

  for (let i = 0; i < 30; i++) await guild.receive(event(guest, "z".repeat(900)));
  assert.ok(turns.at(-1)!.recent.length <= 12 && turns.at(-1)!.recent.every(l => l.text.length <= 500));
});

test("a failed turn is not retried", async () => {
  const { guild, turns, sent } = joinRoom(turn => { if (turn.current.text === "fail") throw new Error("x"); return "ok"; });
  const bad = event(guest, "fail");
  assert.equal(await guild.receive(bad), "failed");
  assert.equal(await guild.receive(bad), "ignored");
  assert.equal(await guild.receive(event(guest, "next")), "replied");
  assert.deepEqual([turns.length, sent.length], [2, 1]);
});

test("server chat and the owner's private DMs never mix", async () => {
  const dir = mkdtempSync(join(tmpdir(), "guild-"));
  const dm = { userId: owner.id, dmChannelId: "950000000000000001" };
  const inputs: string[] = [];
  const replies: string[] = [];
  const send = async (text: string) => { replies.push(text); };
  const coordinator = new Coordinator(join(dir, "conversation.sqlite"),
    { ...dm, project: "synthetic", provider: "p", model: "m", eventsReady: () => true },
    async (_args, input) => {
      inputs.push(input ?? "");
      return JSON.stringify({ threadId: "private-thread", status: "completed", reply: "PRIVATE-REPLY" });
    });
  try {
    const { guild, turns, sent } = joinRoom((turn, tools) => {
      assert.deepEqual(Object.keys(tools), ["no_reply"], "no private tools in a server turn");
      return JSON.stringify(turn);
    });
    const direct = event(owner, "PRIVATE-QUESTION", { guild_id: undefined, channel_id: dm.dmChannelId });
    const ask = event(owner, "PUBLIC-QUESTION what did I DM you?");
    for (const e of [direct, ask]) { await coordinator.receive(e, send); await guild.receive(e); }
    assert.deepEqual([inputs.length, replies], [1, ["PRIVATE-REPLY"]]);
    assert.match(inputs[0]!, /PRIVATE-QUESTION/);
    assert.doesNotMatch(inputs[0]!, /PUBLIC/);
    assert.deepEqual([turns.length, sent.length, sent[0]?.channel], [1, 1, lobby]);
    assert.doesNotMatch(JSON.stringify([turns, sent]), /PRIVATE|private-thread|95000000/);
    assert.equal(await guild.receive(event(guest, "hi", { guild_id: "900000000000000009" })), "ignored");
    assert.equal(await guild.receive(event(guest, "hi", { channel_id: "910000000000000009" })), "ignored");
  } finally {
    await coordinator.close();
    rmSync(dir, { recursive: true, force: true });
  }
  assert.doesNotMatch(readFileSync("dist/src/guild.js", "utf8"), /^import|require\(|process\./m);
  assert.doesNotMatch(readFileSync("dist/src/live.js", "utf8"), /guild\.js|GuildMessages|MessageContent/);
});
