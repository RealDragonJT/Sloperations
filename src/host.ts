import { execFile } from "node:child_process";
import { activityPage, metadataOnly, ResponseDenied, type Call } from "./t3.js";

export type Cli = (args: string[], input?: string) => Promise<string>;

// stdin keeps DM content out of process listings. Never pass the bot token to T3.
export const cli: Cli = (args, input) => new Promise((resolve, reject) => {
  const { HOME, PATH, T3CODE_HOME, XDG_RUNTIME_DIR, LANG } = process.env;
  const child = execFile("t3", args, {
    env: { HOME, PATH, T3CODE_HOME, XDG_RUNTIME_DIR, LANG },
    timeout: input === undefined ? 30_000 : 900_000,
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

const protocol = "2026-07-28";

// A local T3 host can issue scoped, temporary MCP sessions via its own CLI.
export function localMcp(port: number, run: Cli = cli, request = fetch, answerToken?: string,
                         activityThread?: () => string | undefined): Call {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid T3 port");
  let token = "";
  let renewAt = 0;
  return async (method, params) => {
    const name = "name" in params ? params.name : null;
    if (method === "events/poll"
        ? name !== "thread.needs_input" && name !== "thread.input_resolved"
        : method !== "tools/call" || typeof name !== "string" || !["t3_pending_request", "t3_thread_list",
          "t3_project_list", "t3_environment_links", "t3_thread_read"].includes(name)) {
      throw new Error("Unsupported MCP operation");
    }
    if (name === "t3_thread_read") {
      const args = "arguments" in params && params.arguments as Record<string, unknown>;
      if (!args || typeof args.threadId !== "string") throw new Error("Missing thread");
      const chat = args.view === "messages" && args.threadId === activityThread?.();
      const allowed = chat ? activityPage : metadataOnly;
      if (Object.entries(allowed).some(([k, value]) => args[k] !== value) ||
          Object.keys(args).some(k => k !== "threadId" && (chat || k !== "environmentId") && !Object.hasOwn(allowed, k))) {
        throw new Error("Expected a metadata-only read");
      }
    }
    const answering = name === "t3_pending_request" && "arguments" in params &&
      (params.arguments as { action?: string })?.action === "respond";
    const dedicated = answering && answerToken;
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
    if (rpc?.id === 1 && !rpc.error && rpc.result?.isError && answering) {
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
