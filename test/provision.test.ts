import assert from "node:assert/strict";
import test from "node:test";
import { provision, type API, type Layout } from "../src/provision.js";

const guildId = "100000000000000001";
const other = "100000000000000002";
const botId = "100000000000000003";
const ownerId = "100000000000000004";
const target = { guildId, botId, ownerId };
const layout: Layout = {
  guildId, guildName: "Fixture", nickname: "Dispatcher", coordinator: "Nova",
  projects: ["one", "two", "three"], identities: { system: "Dispatcher", agent: "Helper" },
};
const apply = ["--apply", guildId];

function fixture() {
  let sequence = 0;
  const id = () => String(200000000000000000n + BigInt(++sequence));
  const channels: { id: string; guild_id: string; name: string; permission_overwrites: object[] }[] = [];
  const hooks: { id: string; channel_id: string; guild_id: string; user: { id: string } }[] = [];
  const writes: string[] = [];
  const guild = { id: guildId, name: layout.guildName, owner_id: ownerId };
  const bot = { id: botId, bot: true };
  const member = { user: bot, nick: "" };
  const api: API = {
    async get(route) {
      if (route === "/users/@me") return bot;
      if (route === "/guilds/" + guildId) return guild;
      if (route === "/guilds/" + guildId + "/members/" + botId) return member;
      if (route === "/guilds/" + guildId + "/channels") return channels;
      if (route === "/guilds/" + guildId + "/webhooks") return hooks;
      if (route.startsWith("/channels/")) return channels.find(c => c.id === route.split("/")[2]);
      assert.fail("Unexpected read");
    },
    async post(route, body) {
      writes.push(route);
      if (route === "/guilds/" + guildId + "/channels") {
        const channel = { id: id(), guild_id: guildId, ...body } as typeof channels[number];
        channels.push(channel);
        return channel;
      }
      const channel_id = route.split("/")[2]!;
      assert.ok(channels.some(c => c.id === channel_id));
      assert.equal(route, "/channels/" + channel_id + "/webhooks");
      const hook = { id: id(), channel_id, guild_id: guildId, type: 1, user: bot, token: "sensitive", ...body };
      hooks.push(hook);
      return hook;
    },
    async patch(route, body) {
      assert.equal(route, "/guilds/" + guildId + "/members/@me");
      writes.push(route);
      return Object.assign(member, body);
    },
  };
  return { guild, bot, channels, hooks, writes, api };
}

test("a different server, even with the same name and owner, cannot be targeted", async () => {
  const f = fixture();
  const foreign = { ...target, guildId: other };
  await assert.rejects(provision(f.api, foreign, layout, ["--apply", other]), /Wrong server/);
  await assert.rejects(provision(f.api, target, { ...layout, guildId: other }, apply), /Wrong server/);
  for (const args of [["--apply", other], ["--apply"], ["--apply", guildId, other], ["--guild", other]]) {
    await assert.rejects(provision(f.api, target, layout, args), /exact pinned/);
  }
  f.guild.id = other;
  await assert.rejects(provision(f.api, target, layout, apply), /mismatch/);
  assert.deepEqual(f.writes, []);
});

test("incorrect bot, owner, server name and ambiguous layouts fail before writing", async () => {
  const f = fixture();
  for (const patch of [{ ownerId: other }, { botId: other }]) {
    await assert.rejects(provision(f.api, { ...target, ...patch }, layout, apply), /mismatch/);
  }
  await assert.rejects(provision(f.api, target, { ...layout, guildName: "Different" }, apply), /mismatch/);
  await assert.rejects(provision(f.api, target, { ...layout, projects: ["failures"] }, apply), /Duplicate/);
  assert.deepEqual(f.writes, []);
});

test("dry run, private channels, scoped nickname, per-channel hooks and repeatability", async () => {
  const f = fixture();
  const preview = await provision(f.api, target, layout, []);
  assert.equal(preview.changes.length, 20);
  assert.equal(f.writes.length, 0);
  const result = await provision(f.api, target, layout, apply);
  assert.deepEqual(result.changes, preview.changes);
  assert.equal(f.channels.length, 11);
  assert.equal(f.hooks.length, 8);
  assert.equal(Object.keys(result.manifest.routes).length, 8);
  assert.equal(result.manifest.routes.one?.forum, true);
  assert.equal(result.manifest.routes.completed, undefined);
  assert.ok(!JSON.stringify(result.manifest).includes("sensitive"));
  for (const c of f.channels) {
    assert.deepEqual(c.permission_overwrites, [
      { id: guildId, type: 0, deny: "1024", allow: "0" },
      { id: botId, type: 1, deny: "0", allow: "1024" },
    ]);
  }
  f.writes.length = 0;
  const repeat = await provision(f.api, target, layout, apply);
  assert.deepEqual(repeat.changes, []);
  assert.deepEqual(repeat.manifest, result.manifest);
  assert.deepEqual(f.writes, []);
  const added = await provision(f.api, target, { ...layout, projects: [...layout.projects, "four"] }, apply);
  assert.deepEqual(added.changes, ["channel four", "webhook #four"]);
});

test("a channel from another server cannot receive a webhook", async () => {
  const f = fixture();
  const api: API = { ...f.api, async get(route) {
    const item = await f.api.get(route);
    return route.startsWith("/channels/") ? { ...item as object, guild_id: other } : item;
  } };
  await assert.rejects(provision(api, target, layout, apply), /mismatch/);
  assert.equal(f.hooks.length, 0);
  assert.equal(f.channels.length, 2);
  await provision(f.api, target, layout, apply);
  assert.equal(f.channels.length, 11);
  assert.equal(f.hooks.length, 8);
});

test("unexpected access and foreign hooks block the entire plan before writes", async () => {
  const f = fixture();
  await provision(f.api, target, layout, apply);
  f.writes.length = 0;
  const changed = { ...layout, projects: [...layout.projects, "four"] };
  const rules = f.channels.at(-1)!.permission_overwrites;
  rules.push({ type: 0, id: other, allow: "1024", deny: "0" });
  await assert.rejects(provision(f.api, target, changed, apply), /permissions/);
  rules.pop();
  f.hooks[0]!.user = { id: other };
  await assert.rejects(provision(f.api, target, changed, apply), /ownership/);
  assert.deepEqual(f.writes, []);
});
