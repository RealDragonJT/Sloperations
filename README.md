# Sloperations

A self-hosted Discord bridge for [T3 Code](https://github.com/t3dotgg/t3code). When a coding agent needs a decision, the goal is to answer from the original thread or a Discord DM, whichever is closer.

**Early prototype.** You can run the two-way question flow locally today. Both services are simulated. There is no live bot, sign-in flow or background daemon yet.

## Try it offline

Use Node.js 22.14+ (Node 24 recommended) and pnpm 11.1.0. The install downloads development tools. After that, the demo and tests need no network access, accounts or keys.

```sh
pnpm install --frozen-lockfile
pnpm demo
pnpm test
```

The first simulated thread asks which format to export. By default the owner replies with `2`, which the bridge maps to the **JSON** option. Try `pnpm demo 1` to choose CSV instead. A second question is answered inside T3. Its DM closes and a late Discord reply is ignored.

Node 22 may print an experimental warning for its built-in SQLite module.

## How it works

1. [The T3 adapter](src/t3.ts) polls `thread.needs_input` and `thread.input_resolved` for each machine, including child threads. It calls only `t3_pending_request` for questions.
2. [The SQLite ledger](src/ledger.ts) commits each page and its cursor together. It identifies a request by machine alias, thread ID and request ID. Resolved entries suppress stale events after a restart.
3. [The Discord adapter](src/discord.ts) prepares a DM with mentions and link previews disabled. Only a direct reply from the configured owner in that DM channel can be an answer.
4. [The bridge](src/bridge.ts) rechecks the exact pending request and prompt before submitting. If the outcome is uncertain, it defers to T3. It never sends the reply as a new thread message.

[The simulation](src/simulation.ts) supplies the two transports. [The test suite](test/bridge.test.ts) exercises them against real temporary SQLite files.

## Privacy and limits

- Notifications are generic by default. The demo opts into sharing synthetic questions. Enabling `shareQuestions` permits the entire text and choices of supported questions from that source to reach Discord. There is no automatic secret detection. Keep sensitive sources generic.
- Permission approvals always stay in T3. Complex forms, oversized questions and changed prompts also require the original thread. The bridge supports single text questions and simple numbered choices.
- Keep instance configuration, personalities, credentials and databases outside the checkout. The ledger retains routing IDs, cursors, delivery state and prompt fingerprints. Treat it as private even though it omits raw questions and answers.
- Use one worker per database and a stable alias per T3 connection. The first poll starts from now. If history was truncated, the ledger keeps the warning across failures and restarts until the next successful sync for that machine. The caller must handle `truncated: true` on that result. Pending checks can reconcile known questions, but cannot discover every missed event.
- Discord nonce retries have a [limited deduplication window](https://docs.discord.com/developers/resources/message#create-message). A lost receipt can leave an orphan DM. The bridge ignores replies to unknown message IDs.

## Next milestones

- Connect a single T3 environment over authenticated MCP and a private Discord bot over the Gateway. Verify reconnects, event gaps, rate limits and simultaneous answers against both services.
- Add guided setup for multiple machines and an owner-controlled notification policy.
- Build a persistent coordinator that delegates work, tracks blockers and reports completion. Keep optional personalities and memory separate from the rules that authorize actions.

## Contributing

Use synthetic examples in issues, tests and screenshots. Please leave private messages, access tokens, personal configuration and real infrastructure details out of contributions. Run `pnpm test` and `pnpm demo` before opening a pull request.

Licensed under [Apache 2.0](LICENSE).
