# Sloperations

A self-hosted Discord bridge for [T3 Code](https://github.com/t3dotgg/t3code). When a coding agent needs a decision, the goal is to answer from the original thread or a Discord DM, whichever is closer.

**Early prototype.** Try the offline simulator or run a private Discord bot on a single T3 host. The live adapter listens for owner DMs and polls the local T3 server. Server chat is disabled.

## Try it offline

Use Node.js 22.14+ (Node 24 recommended) and pnpm 11.1.0. After installation, the demo and tests need no network access, accounts or keys.

```sh
pnpm install --frozen-lockfile
pnpm demo
pnpm test
```

The first simulated thread asks which format to export. By default the owner replies with `2`, which the bridge maps to the **JSON** option. Try `pnpm demo 1` to choose CSV instead. A second question is answered inside T3. Its DM closes and a late Discord reply is ignored.

Node 22 may print an experimental warning for its built-in SQLite module.

## Run privately on a T3 host

Use a dedicated bot and a dedicated T3 project for the coordinator. The account running the service needs the local `t3` CLI in PATH, a running server with MCP Events support and a signed-in provider. The CLI and MCP formats target the December 2026 nightly builds and may change.

1. Invite the bot to a private server containing the owner. Allow DMs. The client requests only Guilds and Direct Messages intents.
2. Put the bot token alone in a restricted file outside the repository. Configure the following environment variables in a private service manager.
3. Run `pnpm install --frozen-lockfile`, `pnpm build` and `pnpm start`. Keep the state directory across upgrades.

| Variable | Value |
| --- | --- |
| `DISCORD_TOKEN_FILE` | Absolute path to the token file |
| `DISCORD_BOT_ID`, `DISCORD_GUILD_ID`, `DISCORD_OWNER_ID` | Bot user, server and trusted user IDs |
| `STATE_DIRECTORY` | Private directory for the SQLite databases |
| `MACHINE_ALIAS`, `T3_PORT` | Stable machine label and local server port |
| `T3_PROJECT` | ID of the dedicated T3 project |
| `T3_PROVIDER`, `T3_MODEL` | Installed provider instance ID and model ID |
| `SHARE_QUESTIONS` | Optional. Set to `true` only if the owner can receive questions from every local project in Discord. |

DM `!status` to check connectivity without running a model. New instructions wait for the first successful sync. If you message the bot before then, it asks you to resend once connected and never queues the original instruction. A new text DM starts or resumes one persistent conversation. Use Discord's Reply action on a question to answer it. Quoted replies never start a new conversation. Files and audio are ignored.

**Trust boundary.** Anyone controlling the configured Discord account can give instructions to a real agent with the project's permissions. Protect that account, restrict the project and set coordinator instructions there. The local adapter issues temporary T3 sessions with orchestration read and operate scopes. It uses the host CLI for chat and sends polling and question requests only to loopback. DMs and replies are retained in Discord and T3. If the first launch loses its receipt, inspect the dedicated project before recovering the conversation mapping. Never blindly replay a task.

## Provision one private Discord server

Setup runs from the host CLI only. Joining a server, starting the service or receiving a DM never provisions a server. Use a server owned by the configured Discord owner. Grant the bot Manage Channels, Manage Webhooks, View Channels and, if setting a nickname, Change Nickname. No Administrator permission is needed.

Store a private `layout.json` in `STATE_DIRECTORY`, outside this checkout. Replace the placeholders with your own values. Only explicitly listed project slugs will be published as channel names.

```json
{
  "guildId": "YOUR_SERVER_ID",
  "guildName": "Your private server",
  "coordinator": "Nova",
  "nickname": "Dispatch",
  "projects": ["example"],
  "identities": { "system": "Dispatch", "agent": "Assistant" }
}
```

After building, run `pnpm setup:server` with the same private environment as the bot. This previews changes. Review the plan, then run `pnpm setup:server --apply YOUR_SERVER_ID` with the numeric ID copied from Discord. The ID must match both the runtime and the private layout. Setup also checks the logged-in bot, server name and server owner. Run only one setup process at a time.

The command creates private categories and text channels for operations, infrastructure, projects and the coordinator. The owner, bot and server administrators can see them. Existing unrelated channels stay intact. Rerun after a partial failure to add missing resources. Permission drift or ambiguous matches require manual review. It never deletes channels or rewrites their permissions.

One webhook per event destination can use different sender names. Setup verifies the result and saves channel IDs, webhook IDs and configured names in private `routes.json` without webhook tokens. This prepares routing only. The DM service does not yet publish server events or accept server commands.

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

- Expand live coverage of reconnects, history gaps, rate limits and simultaneous answers.
- Add guided setup for multiple machines and an owner-controlled notification policy.
- Add proactive completion reports and richer memory alongside the persistent DM conversation.

## Contributing

Use synthetic examples in issues, tests and screenshots. Please leave private messages, access tokens, personal configuration and real infrastructure details out of contributions. Run `pnpm test` and `pnpm demo` before opening a pull request.

Licensed under [Apache 2.0](LICENSE).
