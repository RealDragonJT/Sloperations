# Guild conversation decisions, offline only

Keep deterministic routing as the default. Use the two replay adapters to test whether a classifier could help with ambiguous follow-ups. Neither the live bot nor the DM path imports this code. There is no guild listener, provider client, credential lookup, persistence, or new dependency.

Run one of these after installation.

```sh
pnpm demo:guild
pnpm demo:guild jev
pnpm demo:guild openai
```

The first command defaults to `off`. The other two simulate the same probabilities in different wire formats. They test parsing and policy. They cannot tell you which model is better. No setting enables hosted calls.

## How to replay

Call `evaluate(scenario, { provider, replay })` in [the offline module](../src/guild-decisions.ts). See [fixtures](../test/guild-decisions.test.ts). Supply a trusted local async function returning a synthetic response for the selected request body. Missing replay, errors, a 500 ms deadline, refusals, incomplete answers and invalid probabilities leave only the baseline decision. The deadline signals cancellation and stops waiting. It cannot stop synchronous code. There are no retries or cross-provider failovers.

- Use invented turns only. Scope is a caller declaration, not a privacy detector. Non-synthetic scenarios are excluded. The request includes only kind, target, question flag and up to 256 UTF-16 units of text per turn, plus reply structure. Text is **not redacted**. Never label real messages as synthetic.
- Ignore reactions and messages addressed elsewhere. Wait for 1.5 seconds of quiet or a missing reply parent. Wake on a settled direct address. Otherwise ignore by default. These are simulated decisions, with timing and address supplied by the fixture.
- Only settled ambient questions and replies reach replay. Include the immediate parent for replies, otherwise at most two preceding turns from the same scenario. Ask about relevance, completeness and missing context together. No history fetch, recursive expansion or timers to re-evaluate. Each invocation stands alone. A future caller would need to coalesce bursts and deduplicate events.
- Abstain if any probability is strictly between 0.2 and 0.8. Otherwise ignore low relevance, wait on incomplete or under-specified relevant turns, and suggest wake for the rest. Context hints never fetch anything. These thresholds are illustrative. The shadow suggestion cannot override the baseline, authorize actions, react, send messages or update memory.

## Provider comparison, checked 2026-12-28

Both hosted systems can evaluate independent questions on shared input and return probabilities, choices and rubric scores. Binary questions make uncertainty explicit without generating dialogue. They require separate provider access if ever connected. T3 sign-in alone is not an integration.

| Option | Integration and uncertainty | Published cost and data handling |
| --- | --- | --- |
| TypeSafe Jev | [OpenAPI schema](https://api.typesafe.ai/openapi.json) documents POST `/v1/systemone`, shared `state`, keyed `questions` and keyed answers. We use `jev-latest` and `noul` (probability of yes). The alias can change. | [Pricing](https://typesafe.ai/pricing) lists $0.042 per million input tokens, free output. [Retention guidance](https://help.typesafe.ai/articles/5974925716) says no training, no fixed standard retention period, optional zero retention. Verify organization settings before use. |
| OpenAI Decisions | [Guide](https://developers.openai.com/api/docs/guides/decisions) and [API reference](https://developers.openai.com/api/reference/typescript/resources/decisions/methods/create) document POST `/v1/decisions`, `gpt-6-luna`, shared `input`, named predicate questions and probability answers in arrays. Handle refusals. Choice and score include distributions and separate confidence. | $0.10 per million uncached input tokens, free output on Decisions. Cache writes and regional rates can change totals. [Data controls](https://developers.openai.com/api/docs/guides/your-data) list no training by default, up to 30 days of abuse logs, eligible zero retention and cache exceptions. |
| Local rules | Use explicit addressing, timing and reply metadata. Easy to audit, misses implicit invitations. No probability estimate. | No provider cost or disclosure. |
| Local [zero-shot classifier](https://huggingface.co/docs/transformers/en/main_classes/pipelines) | Compare candidate labels on-device. Scores still need validation. Multiple forward passes may be needed. | No per-call API fee when run offline. Requires weights, runtime, compute and license review. |
| [Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs) | Useful for richer generated objects. A valid schema alone offers no calibrated uncertainty. Handle refusals and errors. | Model-specific generation costs and hosted data controls. More than this narrow decision needs. |

For 10,000 eligible turns at 500 billed input tokens each including questions, base input would be $0.21 for Jev or $0.50 for Decisions. Actual tokenization, access, latency, accuracy and calibration here are unknown. No paid calls were made. Avoid sending whole channels even with prompt caching.

Before considering a live experiment, require separate privacy and activation approval. Label synthetic conversations with expected actions, compare missed invitations, unwanted wakes, abstentions, context requests and delay against rules, and tune thresholds separately on held-out cases. Keep authorization and any side effects entirely outside the classifier.
