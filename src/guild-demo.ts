import { evaluate, type Scenario } from "./guild-decisions.js";

const provider = process.argv[2] ?? "off";
if (provider !== "off" && provider !== "jev" && provider !== "openai") {
  throw new Error("Expected off, jev or openai");
}
const scenario: Scenario = {
  scope: "synthetic", quietMs: 2000, replying: false,
  current: { kind: "message", target: "ambient", question: true, text: "Can the bot explain the build failure?" }
};
const scores = { relevant: 0.91, incomplete: 0.08, context: 0.12 };
const replay = async () => ({
  answers: provider === "jev"
    ? Object.fromEntries(Object.entries(scores).map(([name, noul]) => [name, { type: "noul", noul }]))
    : Object.entries(scores).map(([name, probability]) => ({ name, type: "predicate", probability }))
});
console.log("Synthetic fixture, simulated scores only", provider, await evaluate(scenario, { provider, replay }));
