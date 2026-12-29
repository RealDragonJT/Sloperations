import { execFile } from "node:child_process";
import { activityPage, metadataOnly, ResponseDenied, type Call } from "./t3.js";

export type Cli = (args: string[], input?: string) => Promise<string>;

// stdin keeps DM content out of process listings. Never pass the bot token to T3.
export const cli: Cli = (args, input) => new Promise((resolve, reject) => {
  const { HOME, PATH, T3CODE_HOME, XDG_RUNTIME_DIR, LANG } = process.env;
  const child = execFile("t3", args, {
    env: { HOME, PATH, T3CODE_HOME, XDG_RUNTIME_DIR, LANG },
    timeout: args.includes("--wait") ? 900_000 : 30_000,
    maxBuffer: 2_000_000,
  }, (error, stdout) => {
    if (error && !(error.code === 2 && input !== undefined)) {
      return reject(new Error("T3 command failed"));
    }
    resolve(stdout.trim());
  });
  child.stdin?.on("error", () => reject(new Error("T3 input failed")));
  child.stdin?.end(input);
});

// The last thing the coordinator said in one exact run.
export const finalReply = (run: Cli) => async (thread: string, runId: string) => {
  const { messages } = JSON.parse(await run(["thread", "show", thread, "--messages", "50", "--json"])) as
    { messages: { role: string; runId: string; text: string }[] };
  return messages.findLast(m => m.role === "assistant" && m.runId === runId)?.text ?? "";
};

const protocol = "2026-07-28";

// The dedicated grant covers these operations and no others. Each is pinned to
// the owner's one conversation and an exact argument shape.
function steering(name: unknown, args: Record<string, unknown>, thread: string | undefined) {
  const text = (...keys: string[]) => keys.every(k => typeof args[k] === "string" && args[k]);
  const only = (...keys: string[]) => Object.keys(args).every(k => keys.includes(k));
  if (!thread || args.threadId !== thread) return false;
  if (name === "t3_thread_send") {
    return args.mode === "queue" && text("message", "clientRequestId") &&
      only("threadId", "mode", "message", "clientRequestId");
  }
  if (name === "t3_queue") {
    return args.action === "promote_to_steer" && text("queuedRunId", "targetRunId") &&
      only("threadId", "action", "queuedRunId", "targetRunId");
  }
  return name === "t3_thread_wait" && text("runId") && typeof args.timeoutMs === "number" && args.timeoutMs <= 5000 &&
    only("threadId", "runId", "timeoutMs", "untilDelegatedWorkSettled");
}

// A local T3 host can issue scoped, temporary MCP sessions via its own CLI.
export function localMcp(port: number, run: Cli = cli, request = fetch, answerToken?: string,
                         activityThread?: () => string | undefined,
                         steerThread?: () => string | undefined,
                         forum?: { thread: string; environment?: string; token: string }): Call {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid T3 port");
  let token = "";
  let renewAt = 0;
  return async (method, params) => {
    const name = "name" in params ? params.name : null;
    const args = ("arguments" in params && params.arguments || {}) as Record<string, unknown>;
    const dm = method === "tools/call" && !!answerToken && steering(name, args, steerThread?.());
    // Separate, explicitly configured credentials. Never extend the DM steering grant.
    if (forum) {
      const upload = name === "t3_attachment_prepare_upload" && !forum.environment;
      const read = name === "t3_thread_read" && args.view === "messages";
      const send = name === "t3_thread_send" && args.mode === "queue";
      const files = name === "t3_thread_send_attachments" && !forum.environment;
      if (!forum.token || method !== "tools/call" || args.environmentId !== forum.environment ||
          (!upload && (args.threadId !== forum.thread || !(read || send || files)))) {
        throw new Error("Invalid forum operation");
      }
    }
    if (!forum && !dm && (method === "events/poll"
        ? name !== "thread.needs_input" && name !== "thread.input_resolved"
        : method !== "tools/call" || typeof name !== "string" || !["t3_pending_request", "t3_thread_list",
          "t3_project_list", "t3_environment_links", "t3_thread_read"].includes(name))) {
      throw new Error("Unsupported MCP operation");
    }
    if (!forum && name === "t3_thread_read") {
      if (typeof args.threadId !== "string") throw new Error("Missing thread");
      const chat = args.view === "messages" && [activityThread?.(), steerThread?.()].includes(args.threadId);
      const allowed = chat ? activityPage : metadataOnly;
      if (Object.entries(allowed).some(([k, value]) => args[k] !== value) ||
          Object.keys(args).some(k => k !== "threadId" && !Object.hasOwn(allowed, k) &&
            (chat ? k !== "beforePosition" || args.threadId !== steerThread?.() || !Number.isSafeInteger(args[k])
              : k !== "environmentId"))) {
        throw new Error("Expected a metadata-only read");
      }
    }
    const writing = !!forum && name !== "t3_thread_read" || dm && name !== "t3_thread_wait" || name === "t3_pending_request" && args.action === "respond";
    const dedicated = forum?.token ?? (writing && answerToken);
    if (!dedicated && (!token || Date.now() >= renewAt)) {
      token = await run(["auth", "session", "issue", "--subject", "mcp-client",
        "--scope", "orchestration:read", "--scope", "orchestration:operate",
        "--label", "Sloperations DM bridge", "--ttl", "12h", "--token-only"]);
      if (!token || /\s/.test(token)) throw new Error("Invalid local session");
      renewAt = Date.now() + 11 * 3600_000;
    }
    const response = await request("http://127.0.0.1:" + port + "/mcp", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
      headers: {
        "content-type": "application/json", accept: "application/json, text/event-stream",
        authorization: "Bearer " + (dedicated || token), "mcp-method": method, "mcp-name": String(name),
        "mcp-protocol-version": protocol,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {
        ...params, _meta: {
          "io.modelcontextprotocol/protocolVersion": protocol,
          "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/events": {} } },
          "io.modelcontextprotocol/clientInfo": { name: "sloperations", version: "0.1.0" },
        },
      } }),
    });
    if (dedicated && [401, 403].includes(response.status)) throw new ResponseDenied();
    if (!dedicated && response.status === 401) renewAt = 0;
    if (!response.ok) throw new Error("Local MCP returned HTTP " + response.status);
    const rpc = await response.json();
    if (rpc?.id === 1 && !rpc.error && rpc.result?.isError && writing) {
      // Only a specific, explicit refusal is safe to distinguish from a lost receipt.
      const text = rpc.result.content?.[0]?.text;
      let code: unknown;
      try { code = JSON.parse(text)?.code; } catch { /* Keep unstructured failure details private. */ }
      if (code === "runtime_mode_escalation_denied") throw new ResponseDenied();
    }
    if (rpc?.id !== 1 || rpc.error || !rpc.result || rpc.result.isError) throw new Error("MCP call failed");
    return method === "events/poll" ? rpc.result : rpc.result.structuredContent;
  };
}
