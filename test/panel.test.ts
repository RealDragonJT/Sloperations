import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Interaction } from "discord.js";
import { Bridge } from "../src/bridge.js";
import { localMcp } from "../src/host.js";
import { onControl } from "../src/interactions.js";
import { Panels } from "../src/panel.js";
import { Inbox, Machine, owner, question, reply, ticket } from "../src/simulation.js";

const target = { guildId: "100000000000000", botId: "200000000000000", ownerId: owner.userId };
const channel = "300000000000000";
const message = "400000000000000";
const manifest = { ...target, identities: { coordinator: "Nova" },
  routes: { example: { channelId: channel, webhookId: "500000000000000" } } };
const config = { alias: "work", environmentId: "host", threads: { [ticket.threadId]: "example" },
  questionChannels: ["example"] };

function setup(path = ":memory:") {
  const machine = new Machine();
  const inbox = new Inbox();
  const writes: {content: string; components: { components: { custom_id: string; label: string }[] }[]}[] = [];
  const replies: string[] = [];
  const dms: string[] = [];
  const rules = [
    { id: target.guildId, type: 0, deny: "1024", allow: "0" },
    { id: target.botId, type: 1, deny: "0", allow: "1024" },
  ];
  const write = async (route: string, options?: { body?: unknown }) => {
    assert.ok(route.startsWith("/channels/" + channel + "/messages"));
    const payload = options!.body as typeof writes[number] & { allowed_mentions: unknown };
    assert.deepEqual(payload.allowed_mentions, { parse: [] });
    writes.push(payload);
    return { id: message, channel_id: channel, author: { id: target.botId } };
  };
  const rest = { post: write, patch: write, get: async (route: string) => route.startsWith("/guilds/")
    ? { id: target.guildId, owner_id: owner.userId }
    : { id: channel, name: "example", guild_id: target.guildId, type: 0, parent_id: "parent",
      permission_overwrites: rules } };
  const panels = new Panels(rest, target, manifest, config, machine.t3);
  const bridge = new Bridge(path, owner, inbox, new Map([["work", { t3: machine.t3, shareQuestions: true, panels }]]));
  machine.ask();
  const sync = () => bridge.reconcile("work", [ticket]);
  const id = (row = 0, index = 0) => writes[0]!.components[row]!.components[index]!.custom_id;
  const click = (customId: string, extra: object = {}) => onControl({
    customId, guildId: target.guildId, channelId: channel, applicationId: target.botId,
    message: { id: message, author: { id: target.botId } }, user: { id: owner.userId },
    isButton: () => true, isStringSelectMenu: () => false, isModalSubmit: () => false,
    deferReply: async () => {}, editReply: async (text: string) => replies.push(text), ...extra,
  } as unknown as Interaction, target, bridge, { discuss: async (_, q, send) => send("Discuss " + q.question) },
  async text => { dms.push(text); });
  return { machine, inbox, writes, replies, dms, rules, sync, id, click, bridge };
}

test("project controls bind to one owner, server, bot, question and delivery across restarts", async t => {
  const dir = mkdtempSync(join(tmpdir(), "controls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "tickets.sqlite");
  const first = setup(path);
  await first.sync();
  assert.equal(first.inbox.messages.size, 0);
  assert.equal(first.writes[0]!.components[0]!.components[1]!.label, "JSON");
  const button = first.id(0, 1);
  assert.equal(await first.bridge.reply(reply(message, "2")), "ignored");
  await first.bridge.close();
  const s = setup(path);
  await s.sync();
  assert.equal(s.writes.length, 0);
  for (const wrong of [{ guildId: "other" }, { user: { id: "other" } }, { applicationId: "other" },
    { channelId: "other" }, { message: { id: "other", author: { id: target.botId } } }]) {
    await s.click(button, wrong);
  }
  await s.click("sq:" + "0".repeat(24) + ":pick-1");
  assert.equal(s.machine.answers.length, 0);
  await Promise.all([s.click(button), s.click(button)]);
  assert.deepEqual(s.machine.answers, [{ format: "JSON" }]);
  assert.deepEqual(s.writes[0]!.components, []);
  assert.equal(s.bridge.questionUrl("work", ticket.threadId), undefined);
  await s.bridge.close();
});

test("discussion opens only on demand and leaves the original question active", async () => {
  const s = setup();
  await s.sync();
  await s.click(s.id(1));
  assert.match(s.dms[0]!, /Discuss Which format.*[\s\S]+discord.com\/channels/);
  assert.equal(s.machine.answers.length, 0);
  s.machine.resolve();
  await s.click(s.id());
  assert.deepEqual(s.writes[1]?.components, []);
  assert.equal(s.machine.answers.length, 0);
  await s.bridge.close();
});

test("custom modal preserves literal numeric text and select menus dispatch labels", async () => {
  const s = setup();
  s.machine.questions = [{ ...question, allowCustomAnswer: true }];
  await s.sync();
  let modal = "";
  await s.click(s.id(1), { showModal: async (m: { toJSON(): { custom_id: string } }) => {
    modal = m.toJSON().custom_id;
  } });
  assert.match(modal, /:submit$/);
  assert.equal(s.machine.answers.length, 0);
  await s.click(modal, { isModalSubmit: () => true, fields: { getTextInputValue: () => "2" } });
  assert.deepEqual(s.machine.answers, [{ format: "2" }]);
  await s.bridge.close();
  const menu = setup();
  menu.machine.questions = [{ ...question, options: Array.from({ length: 7 }, (_, i) =>
    ({ label: "Item " + i, description: "" })) }];
  await menu.sync();
  await menu.click(menu.id(), { isStringSelectMenu: () => true, values: ["6"] });
  assert.deepEqual(menu.machine.answers, [{ format: "Item 6" }]);
  await menu.bridge.close();
});

test("permission drift prevents publication and submission, changed prompts close safely", async () => {
  const s = setup();
  const rule = s.rules.pop()!;
  await assert.rejects(s.sync());
  assert.equal(s.writes.length, 0);
  s.rules.push(rule);
  await s.sync();
  s.rules.pop();
  await s.click(s.id());
  assert.equal(s.machine.answers.length, 0);
  s.rules.push(rule);
  s.machine.questions = [{ ...question, question: "Different?" }];
  await s.click(s.id());
  assert.equal(s.machine.answers.length, 0);
  assert.deepEqual(s.writes[1]?.components, []);
  await s.bridge.close();
});

test("dedicated credential is confined to pending request responses", async () => {
  const seen: string[] = [];
  const call = localMcp(4444, async () => "reader", async (_, init) => {
    seen.push(new Headers(init?.headers).get("authorization")!);
    return Response.json({ id: 1, result: { structuredContent: {} } });
  }, "writer");
  for (const action of ["list", "read", "respond", "read"]) {
    await call("tools/call", { name: "t3_pending_request", arguments: { action } });
  }
  await call("tools/call", { name: "t3_thread_list", arguments: {} });
  await assert.rejects(call("tools/call", { name: "t3_thread_send", arguments: { action: "respond" } }));
  assert.deepEqual(seen, ["Bearer reader", "Bearer reader", "Bearer writer", "Bearer reader", "Bearer reader"]);
});
