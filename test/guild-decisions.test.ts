import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decider } from "../src/guild-decisions.js";

// Synthetic text, a fake key and a mocked fetch. No provider is contacted.
const dir = mkdtempSync(join(tmpdir(), "decider-"));
const key = join(dir, "key");
writeFileSync(key, "synthetic\n");
test.after(() => rmSync(dir, { recursive: true, force: true }));
const env = (name: string) => ({ GUILD_DECIDER: name, GUILD_DECIDER_KEY_FILE: key });
const say = (text: string) => ({ from: "person" as const, text });
const answers = {
  jev: (p: unknown) => ({ answers: { relevant: { type: "noul", noul: p } } }),
  openai: (p: unknown) => ({ answers: [{ name: "relevant", type: "predicate", probability: p }] }),
};

test("either provider can skip a clearly unrelated message and sees only short server text", async () => {
  for (const name of ["jev", "openai"] as const) {
    let p = 0.05;
    const seen: { url: string; init: RequestInit }[] = [];
    const decide = decider(env(name), (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return Response.json(answers[name](p));
    }) as typeof fetch)!;
    const current = say("<@920000000000000001> " + "a".repeat(300) + "TAIL");
    assert.equal(await decide(current, [say("dropped"), say("one"), say("two")]), false);
    for (p of [0.21, 0.5, 0.95]) assert.equal(await decide(current, []), true);
    const body = String(seen[0]!.init.body);
    assert.match(seen[0]!.url, name === "jev" ? /^https:\/\/api\.typesafe\.ai\/v1\/systemone$/ : /^https:\/\/api\.openai\.com\/v1\/decisions$/);
    assert.match(body, /@someone/);
    assert.doesNotMatch(body, /9200000|TAIL|dropped|synthetic/);
    assert.equal(new Headers(seen[0]!.init.headers).get("authorization"), "Bearer synthetic");
  }
});

test("the coordinator still gets the message when a provider is absent, down, slow or wrong", async () => {
  assert.equal(decider({}), undefined);
  assert.throws(() => decider({ GUILD_DECIDER: "other" }));
  assert.throws(() => decider({ GUILD_DECIDER: "jev" }));
  const hang = ((_: string, init: RequestInit) => new Promise((_, fail) =>
    init.signal!.addEventListener("abort", () => fail(new Error("aborted"))))) as unknown as typeof fetch;
  const alive = setTimeout(() => {}, 1000);
  for (const request of [async () => { throw new Error("down"); }, async () => new Response("", { status: 500 }),
    async () => new Response("no"), async () => Response.json({ answers: [] }),
    async () => Response.json(answers.openai(7)), hang] as (typeof fetch)[]) {
    assert.equal(await decider(env("openai"), request, 20)!(say("hi"), []), true);
  }
  clearTimeout(alive);
  const never = (async () => assert.fail("Sent")) as typeof fetch;
  assert.equal(await decider(env("jev"), never)!(say("password: hunter2"), []), true, "likely secrets are never sent");
});
