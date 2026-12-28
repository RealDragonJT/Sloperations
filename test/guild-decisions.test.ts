import assert from "node:assert/strict";
import test from "node:test";
import { evaluate, type Scenario } from "../src/guild-decisions.js";

const current = { kind: "message", target: "ambient", question: true, text: "Build broken?" } as const;
const sample: Scenario = { scope: "synthetic", quietMs: 1500, replying: false, current };
const jev = (relevant = 0.9, incomplete = 0.1, context = 0.1) => ({
  answers: {
    relevant: { type: "noul", noul: relevant },
    incomplete: { type: "noul", noul: incomplete },
    context: { type: "noul", noul: context }
  }
});
const answers = [
  { name: "context", type: "predicate", probability: 0.05 },
  { name: "relevant", type: "predicate", probability: 0.95 },
  { name: "incomplete", type: "predicate", probability: 0.1 }
];

test("off, private and deterministic cases never invoke replay", async () => {
  let calls = 0;
  const replay = async () => { calls++; return jev(); };
  const run = (input: Partial<Scenario>) => evaluate({ ...sample, ...input }, { provider: "jev", replay });
  assert.deepEqual(await evaluate(sample, { replay }), { baseline: "ignore", status: "off" });
  assert.equal((await run({ scope: "private" })).status, "excluded");
  assert.equal((await run({ current: { ...current, kind: "reaction", target: "bot" } })).baseline, "ignore");
  assert.equal((await run({ current: { ...current, target: "other" } })).baseline, "ignore");
  assert.equal((await run({ current: { ...current, question: false } })).baseline, "ignore");
  assert.equal((await run({ current: { ...current, target: "bot" } })).baseline, "wake");
  assert.equal((await run({ quietMs: 1499 })).baseline, "wait");
  assert.deepEqual(await run({ replying: true }), { baseline: "wait", status: "settled", context: "parent" });
  assert.equal(calls, 0);
});

test("Jev shares a bounded synthetic window and strips metadata and output actions", async () => {
  const rich = { ...current, authorId: "secret", attachments: ["secret"], text: "a".repeat(256) + "secret" };
  const bodies: unknown[] = [];
  const result = await evaluate({ ...sample, current: rich, recent: [{ ...current, text: "secret" }, rich, rich] }, {
    provider: "jev", replay: async body => { bodies.push(body); return { ...jev(), post: "secret", owner: true }; }
  });
  assert.equal(bodies.length, 1);
  assert.doesNotMatch(JSON.stringify(bodies), /secret/);
  const { model, questions, state } = JSON.parse(JSON.stringify(bodies[0]));
  assert.equal(model, "jev-latest");
  assert.deepEqual(Object.keys(questions), ["relevant", "incomplete", "context"]);
  assert.equal(questions.relevant.type, "noul");
  assert.equal(state.recent.length, 2);
  assert.equal(state.current.text.length, 256);
  assert.deepEqual(result, { baseline: "ignore", shadow: "wake", status: "scored",
    probabilities: { relevant: 0.9, incomplete: 0.1, context: 0.1 } });
});

test("Decisions matches predicates by name and uses only the immediate parent for replies", async () => {
  let sent: unknown;
  const result = await evaluate({ ...sample, replying: true, parent: current, recent: [current] }, {
    provider: "openai", replay: async body => { sent = body; return { answers }; }
  });
  const { model, questions, input } = JSON.parse(JSON.stringify(sent));
  assert.equal(model, "gpt-6-luna");
  assert.equal(questions.length, 3);
  assert.equal(questions[0].type, "predicate");
  assert.deepEqual(JSON.parse(input), { current, replying: true, parent: current, recent: [] });
  assert.equal(result.shadow, "wake");
  assert.equal(result.baseline, "ignore");
});

test("wait, request context, ignore or abstain without changing baseline", async () => {
  const run = (response: unknown) => evaluate(sample, { provider: "jev", replay: async () => response });
  assert.equal((await run(jev(0.9, 0.9))).shadow, "wait");
  assert.equal((await run(jev(0.9, 0.1, 0.9))).context, "recent");
  assert.equal((await run(jev(0.1))).shadow, "ignore");
  const uncertain = await run(jev(0.51));
  assert.equal(uncertain.status, "uncertain");
  assert.equal(uncertain.shadow, undefined);
  for (const bad of [jev(1.2), jev(NaN), {}, { answers }]) {
    assert.deepEqual(await run(bad), { baseline: "ignore", status: "invalid" });
  }
  for (const bad of [answers.slice(1), [answers[0], answers[0], answers[1]], [...answers.slice(1), { type: "refusal", name: "context" }]]) {
    assert.deepEqual(await evaluate(sample, { provider: "openai", replay: async () => ({ answers: bad }) }),
      { baseline: "ignore", status: "invalid" });
  }
});

test("missing, failed or hung replay falls back without retries or error text", async () => {
  const provider = "openai";
  const fallback = { baseline: "ignore", status: "unavailable" };
  assert.deepEqual(await evaluate(sample, { provider }), fallback);
  assert.deepEqual(await evaluate(sample, { provider, replay: async () => { throw Error("private"); } }), fallback);
  let calls = 0;
  let aborted = false;
  assert.deepEqual(await evaluate(sample, { provider, replay: async (_, signal) => {
    calls++;
    signal.addEventListener("abort", () => { aborted = true; });
    return new Promise(() => {});
  } }), fallback);
  assert.equal(calls, 1);
  assert.equal(aborted, true);
});
