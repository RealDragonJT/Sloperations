# Server chat decisions

[Server chat](../README.md#optional-server-chat) needs no classifier. By default the coordinator sees every message that isn't directed at it and decides whether to respond. The owner's own text skips the decider. Mentions and replies to the coordinator also skip it. They always reach it from anyone with [wake access](../README.md#server-access) and never from anyone else.

An optional decider can save turns by skipping messages that plainly aren't for the coordinator. Set `GUILD_DECIDER` to `jev` or `openai` and `GUILD_DECIDER_KEY_FILE` to a protected file with that provider's key. It asks one question, whether a reply would fit. A probability of 0.2 or less skips the turn, and the message stays as context for the next one. This threshold is a starting guess, not a measured value. Anything else wakes the coordinator, including an error, a refusal or a 3 second timeout. Requests are never retried or sent to the other provider. Bad settings leave the decider off.

The request holds up to 256 characters each from the current message and up to two waiting messages, and whether each came from a person or a bot. Names, mention IDs, DMs, notes and the coordinator's own words are left out. Messages that look like they contain a secret aren't sent. Other text **is not redacted**, so using a decider shares server chat with that provider.

## Providers, checked 2026-12-28

| Option | API | Published cost and data handling |
| --- | --- | --- |
| TypeSafe Jev | [POST `/v1/systemone`](https://api.typesafe.ai/openapi.json) with `jev-latest`. The alias can change. | [$0.042 per million input tokens](https://typesafe.ai/pricing), free output. [No training and no fixed standard retention period](https://help.typesafe.ai/articles/5974925716), optional zero retention. |
| OpenAI Decisions | [POST `/v1/decisions`](https://developers.openai.com/api/docs/guides/decisions) with `gpt-6-luna`. | $0.10 per million uncached input tokens, free output. [No training by default, up to 30 days of abuse logs](https://developers.openai.com/api/docs/guides/your-data). |

Tests use mocked responses. Accuracy on real conversation is unknown.
