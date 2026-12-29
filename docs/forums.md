# Private project forums

**Owner messages can start real agent work.** Use a dedicated server, restrict T3 grants and treat the owner account, host and bot as trusted. Server administrators can bypass channel permissions. The forum check rejects extra administrator roles and unexpected channel grants. Ordinary messages and files remain in Discord. Never include secrets in chat. The bridge filters common credential patterns, but cannot detect every secret.

## Pilot one thread

1. Enable the Message Content intent. Grant the bot View Channel, Read Message History, Send Messages, Send Messages in Threads, Manage Threads, Attach Files and Manage Webhooks.
2. Follow the [server setup instructions](../README.md#provision-one-private-discord-server). To test with an existing private type-15 forum, pin its name and IDs in the private manifest alongside the operations routes. For example, the route entry for `example` is `{"channelId":"FORUM_ID","webhookId":"HOOK_ID","forum":true}`. Use a bot-owned webhook named Sloperations. Deny View Channel to everyone and allow it to the bot account. Its managed integration role may have the same grant. Keep real settings outside the checkout.
3. Give each participating machine a protected T3 MCP token file with orchestration read and operate access. Use the least runtime mode the selected projects need. Keep the DM steering token separate. Start with one disposable thread in the private fleet entry.

```json
{
  "alias": "workstation",
  "environmentId": "LINKED_ID",
  "threads": { "TEST_THREAD_ID": "example" },
  "shareQuestions": true,
  "questionChannels": ["example"],
  "forums": { "threads": ["TEST_THREAD_ID"], "tokenFile": "/private/forum-token" }
}
```

4. Set `PROJECT_FORUMS=true` and restart. Confirm the starter opens the right thread, a short owner message reaches it once, the reply returns, and a restart reuses the post. Check question buttons, file access and archive behavior. On a phone, expand the finished progress message and check the final answer separately.
5. Use `"all": true` instead of the forum thread list only after authorizing conversations across that machine. By default the bridge selects open user-created web and mobile threads. It skips children, delegated work, settled and snoozed threads and common review, benchmark, temporary and automation titles. Keep sensitive projects on a separate source or opt in thread by thread. Unmapped work uses `miscellaneous`. Set optional `owner`, provider and `agent` display names under `identities` and HTTPS avatar URLs under the matching `avatars` keys in the private layout.
6. To disable mirroring, turn off `PROJECT_FORUMS` and restart. Retain the private databases. Re-enabling resumes from their cursors, including messages sent while offline.

## Files

Text can travel through a T3 environment link. Native T3 uploads require a direct endpoint. On linked machines use `forums.port` for a private loopback tunnel to the matching T3 server and supply that endpoint's grant. A link alone cannot forward an upload. If it is unavailable, send the file in T3.

To mirror T3 attachments, set `forums.userdata` to the matching trusted local T3 userdata directory. Its environment ID, SQLite message projection and attachments must be readable. The MCP message view alone omits attachment metadata. Only native attachments belonging to that exact message are eligible, up to 10 MiB each. Workspace paths in Markdown never trigger file reads. Without userdata, outbound mirroring is text only. Keep the store private and avoid mounting a live SQLite database over a network filesystem.

## Delivery and recovery

One SQLite database per environment binds the server, owner and bot. Keep one worker, stable aliases and a consistent grant during retries. The databases contain post IDs, receipts, pending sends and cursors. Existing conversations start at the newest message without an old transcript. Missing or settled threads archive their posts. Renames and reopens reuse the post. Changing an existing mapping's project or forum requires manual review.

Discord history is read in message order. Only original owner messages and local replies in mapped posts can give instructions. Forwarded messages, bots and webhook echoes are ignored. Text queues a turn with a stable request ID. A reply to a question targets its exact request. Access denials and uncertain answers require T3. Recheck T3 before repeating an instruction after a credential change or database restore.

The bridge reads the messages view, mirrors web and mobile owner messages, and uses the last provider message of a completed eligible run as its answer. Earlier public updates share one silent message that collapses on completion. The final answer has its own 4,000-character text budget.

Compact tables stay inline as copyable monospace text. Each larger table arrives as a single original Markdown attachment, such as `table-1.md`. Discord can render the table directly and lets you view or download the source. Images attached to the original message still arrive separately.

Very long runs and outages can exceed T3's 50-run metadata window. Review gaps in T3. Discord webhooks have no general exactly-once guarantee. Recovery checks recent bot-owned messages for a matching component ID or file metadata before retrying.
