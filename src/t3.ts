export type Topic = "thread.needs_input" | "thread.input_resolved";
export type Kind = "user_input" | "approval";
export class ResponseDenied extends Error {}
export type Key = { threadId: string; requestId: string };
export type Input = Key & { kind: Kind; occurredAt?: string };
export type Question = {
  id: string;
  question: string;
  options: { label: string; description: string }[];
  allowCustomAnswer: boolean;
};

// The transport owns authentication, JSON-RPC errors and MCP result decoding.
// For tools/call, return structuredContent only after checking isError.
export type Call = (method: "events/poll" | "tools/call", params: object) => Promise<unknown>;

// Request run history past the message range. Never acknowledge a child result
// by fetching its final message as a side effect of checking a handoff.
export const metadataOnly = { runLimit: 50, afterPosition: 2147483647, limit: 1, maxCharsPerItem: 1 } as const;
export const activityPage = { view: "messages", limit: 25, maxCharsPerItem: 1, runLimit: 25 } as const;

export type Sent = { messageId: string; runId: string };
export type Progress = {
  active: string | undefined;
  pending: number;
  runs: Map<string, { ordinal: number; status: string }>;
  messages: Map<string, { runId: string; read: boolean }>;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseInput(topic: Topic, entry: unknown): Input {
  const event = record(entry) && entry.data;
  if (!record(event) || event.type !== topic ||
      !nonempty(event.threadId) || !nonempty(event.requestId) ||
      (event.kind !== "user_input" && event.kind !== "approval")) {
    throw new Error("Invalid T3 input event");
  }
  return { threadId: event.threadId, requestId: event.requestId, kind: event.kind,
    occurredAt: nonempty(event.occurredAt) ? event.occurredAt : undefined };
}

// Only the simple, unambiguous subset of the question schema is answerable.
function simpleQuestion(questions: unknown[]): Question | null {
  const q = questions[0];
  if (questions.length !== 1 || !record(q) || !nonempty(q.id) ||
      !nonempty(q.question) || !Array.isArray(q.options) ||
      (q.multiSelect !== undefined && q.multiSelect !== false) ||
      q.minSelections !== undefined || q.initialAnswer !== undefined ||
      (q.allowCustomAnswer !== undefined && typeof q.allowCustomAnswer !== "boolean")) {
    return null;
  }
  const options = [];
  for (const option of q.options) {
    if (!record(option) || !nonempty(option.label) || typeof option.description !== "string" ||
        option.value !== undefined || option.preview !== undefined) return null;
    options.push({ label: option.label, description: option.description });
  }
  const allowCustomAnswer = q.allowCustomAnswer ?? options.length === 0;
  if (!allowCustomAnswer && !options.length) return null;
  return { id: q.id, question: q.question, options, allowCustomAnswer };
}

// Reduce untrusted titles to a fixed vocabulary at the transport boundary.
// Never retain a title, prompt, path, branch or free-form provider output.
function category(title: unknown) {
  const text = typeof title === "string" ? title.slice(0, 300) : "";
  if (/\b(review|audit|pull request|pr)\b/i.test(text)) return "Code review";
  if (/\b(deploy\w*|release|rollout)\b/i.test(text)) return "Release work";
  if (/\b(repair|fix\w*|debug\w*|bug|failure|crash)\b/i.test(text)) return "Troubleshooting";
  if (/\b(test\w*|verify|verification|qa)\b/i.test(text)) return "Verification";
  if (/\b(maintenance|updates?|upgrade\w*|backup\w*)\b/i.test(text)) return "Maintenance";
  if (/\b(research|investigat\w*|explore|analy\w*)\b/i.test(text)) return "Investigation";
  if (/\b(design|mockup\w*|ui|layout|prototype)\b/i.test(text)) return "Design";
  if (/\b(implement\w*|add|build\w*|create|integrat\w*)\b/i.test(text)) return "Implementation";
  return "Agent task";
}

export class T3 {
  constructor(private readonly call: Call, private readonly environmentId?: string) {}

  private tool(name: string, args: object) {
    return this.call("tools/call", { name, arguments: {
      ...args, ...(this.environmentId ? { environmentId: this.environmentId } : {}),
    } });
  }

  async runOutcome(threadId: string, runId: string, environmentId: string): Promise<{
    status: "completed" | "failed" | "interrupted" | "cancelled" | "rolled_back";
    ended: number; reason?: string; project?: string;
  } | undefined> {
    if (this.environmentId && this.environmentId !== environmentId) throw new Error("Unexpected source");
    const data = await this.tool("t3_thread_read", { threadId, ...metadataOnly });
    if (!record(data) || !record(data.thread) || data.thread.threadId !== threadId ||
        !Array.isArray(data.items) || data.items.length || !Array.isArray(data.recentRuns)) {
      throw new Error("Invalid run metadata");
    }
    const t = data.thread;
    const expected = "t3-thread://v2/" + environmentId + "/" + threadId;
    if (t.link != null && (!nonempty(t.link) || (t.link !== expected && !t.link.endsWith("](" + expected + ")")))) {
      throw new Error("Unexpected thread link");
    }
    if (t.movedTo) return;
    const found = data.recentRuns.filter(record).filter(r => r.runId === runId);
    if (found.length !== 1) return;
    const run = found[0]!;
    const { status, completedAt } = run;
    if (!nonempty(completedAt) || !Number.isFinite(Date.parse(completedAt))) return;
    const ended = Date.parse(completedAt);
    // New activity can delay a success report but cannot undo an exact failure.
    // Keep arbitrary provider output, paths and credentials out of Discord.
    if (status === "failed" || status === "interrupted") {
      const early = !run.executedModel && nonempty(run.requestedAt) && ended - Date.parse(run.requestedAt) <= 30000;
      const reason = status === "interrupted" ? "Work stopped before completion. Check the last step before resuming."
        : early ? "The run failed before model execution was confirmed. Check provider access and quota or switch providers."
        : "Check the failed step in T3 before retrying.";
      return { status, ended, reason } as const;
    }
    if (t.pendingRequestCount !== 0 || t.blockedOnThreadWait || t.activeRunId != null ||
        (t.pullRequests != null && (!Array.isArray(t.pullRequests) ||
          t.pullRequests.some(pr => !record(pr) || pr.watching || pr.watchStartedAt != null))) ||
        (t.pendingBackgroundTasks != null && (!Array.isArray(t.pendingBackgroundTasks) ||
          t.pendingBackgroundTasks.length))) return;
    const busy = (status: unknown) => typeof status === "string" &&
      ["preparing", "queued", "starting", "running", "waiting"].includes(status);
    if (busy(t.status) || data.recentRuns.some(r => !record(r) || busy(r.status))) return;
    if (status === "completed" || status === "cancelled" || status === "rolled_back") {
      const owned = t.latestRunId === runId && t.createdBy === "agent" && t.creationSource === "mcp" &&
        t.status === "completed" && t.archived === false && t.settled === false && !t.snoozed &&
        !t.linkedPullRequest && nonempty(t.projectId);
      return { status, ended, reason: undefined, project: owned ? String(t.projectId) : undefined } as const;
    }
  }

  async settleOwned(threadId: string, runId: string, environmentId: string) {
    const current = await this.runOutcome(threadId, runId, environmentId);
    if (current?.status !== "completed" || !current.project) return false;
    const schedules = await this.tool("list_scheduled_tasks", { projectId: current.project });
    if (!record(schedules) || !Array.isArray(schedules.tasks) ||
        schedules.tasks.some(task => !record(task) || task.boundThreadId === threadId)) return false;
    const latest = await this.runOutcome(threadId, runId, environmentId);
    if (latest?.status !== "completed" || latest.project !== current.project) return false;
    await this.tool("t3_thread_organize", { threadId, action: "settle" });
    return true;
  }

  // Nothing running, queued or waiting for an answer.
  async idle(threadId: string) {
    const data = await this.tool("t3_thread_read", { threadId, ...metadataOnly });
    if (!record(data) || !record(data.thread) || data.thread.threadId !== threadId || !Array.isArray(data.recentRuns)) {
      throw new Error("Invalid thread metadata");
    }
    return data.thread.activeRunId == null && data.thread.pendingRequestCount === 0 &&
      data.recentRuns.every(run => record(run) && ["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(String(run.status)));
  }

  async ownerActivity(threadId: string, projectId: string, now: number) {
    if (this.environmentId) throw new Error("Activity is local only");
    const data = await this.tool("t3_thread_read", { threadId, ...activityPage });
    if (!record(data) || !record(data.thread) || data.thread.threadId !== threadId ||
        data.thread.projectId !== projectId || data.thread.movedTo || data.thread.archived ||
        !Array.isArray(data.items) || !Array.isArray(data.recentRuns)) throw new Error("Invalid activity page");
    let latest: number | undefined;
    for (const item of data.items) {
      if (!record(item) || item.type !== "user_message" || item.createdBy !== "user" ||
          (item.creationSource !== "web" && item.creationSource !== "mobile") ||
          item.senderThreadId != null || (item.sourceThreadId != null && item.sourceThreadId !== threadId) ||
          (item.visibility != null && item.visibility !== "local") ||
          !nonempty(item.runId) || !nonempty(item.updatedAt)) continue;
      const run = data.recentRuns.find(r => record(r) && r.runId === item.runId);
      if (!record(run) || !nonempty(run.requestedAt)) continue;
      // Neither a late edit nor a delayed replay starts a fresh window.
      const updated = Date.parse(item.updatedAt), requested = Date.parse(run.requestedAt);
      const at = Math.min(updated, requested);
      if (Number.isFinite(at) && updated <= now && requested <= now && at > (latest ?? 0)) latest = at;
    }
    return latest;
  }

  // Always a new turn. It can never answer a pending question.
  async queueDM(threadId: string, id: string, message: string): Promise<Sent> {
    const data = await this.tool("t3_thread_send", { threadId, message, mode: "queue", clientRequestId: id });
    if (!record(data) || data.threadId !== threadId || !nonempty(data.messageId) || !nonempty(data.runId)) {
      throw new Error("Invalid send receipt");
    }
    return { messageId: data.messageId, runId: data.runId };
  }

  async steerDM(threadId: string, queuedRunId: string, targetRunId: string) {
    await this.tool("t3_queue", { action: "promote_to_steer", threadId, queuedRunId, targetRunId });
  }

  // Reads the newest page, then older ones only while a sought message is missing.
  async progress(threadId: string, seek: readonly string[] = []): Promise<Progress> {
    const read = async (beforePosition?: number) => {
      const data = await this.tool("t3_thread_read", { threadId, ...activityPage,
        ...(beforePosition === undefined ? {} : { beforePosition }) });
      if (!record(data) || !record(data.thread) || data.thread.threadId !== threadId || data.thread.movedTo ||
          typeof data.thread.pendingRequestCount !== "number" ||
          !Array.isArray(data.items) || !Array.isArray(data.recentRuns)) throw new Error("Invalid progress page");
      for (const item of data.items) {
        if (!record(item) || item.type !== "user_message" || !nonempty(item.messageId) || !nonempty(item.runId)) continue;
        if (!messages.has(item.messageId)) {
          messages.set(item.messageId, { runId: item.runId, read: item.status === "completed" });
        }
      }
      return { thread: data.thread, runs: data.recentRuns, earlier: data.earlierPosition };
    };
    const runs: Progress["runs"] = new Map(), messages: Progress["messages"] = new Map();
    const first = await read();
    for (const run of first.runs) {
      if (!record(run) || !nonempty(run.runId) || !nonempty(run.status) || typeof run.ordinal !== "number") {
        throw new Error("Invalid run");
      }
      runs.set(run.runId, { ordinal: run.ordinal, status: run.status });
    }
    let { earlier } = first;
    for (let page = 1; page < 12 && typeof earlier === "number" && earlier > 0 && seek.some(id => !messages.has(id)); page++) {
      ({ earlier } = await read(earlier));
    }
    const active = first.thread.activeRunId;
    return { active: nonempty(active) ? active : undefined, pending: Number(first.thread.pendingRequestCount), runs, messages };
  }

  async waitRun(threadId: string, runId: string, timeoutMs: number, settled = false) {
    const data = await this.tool("t3_thread_wait", { threadId, runId, timeoutMs,
      ...(settled ? { untilDelegatedWorkSettled: true } : {}) });
    if (!record(data) || data.threadId !== threadId || typeof data.timedOut !== "boolean" || !nonempty(data.status)) {
      throw new Error("Invalid wait result");
    }
    return { timedOut: data.timedOut, status: data.status, runId: nonempty(data.runId) ? data.runId : runId,
      resultRunId: record(data.resultRun) && nonempty(data.resultRun.runId) ? data.resultRun.runId : undefined };
  }

  async links() {
    if (this.environmentId) throw new Error("Discovery is local only");
    const data = await this.tool("t3_environment_links", {});
    if (!record(data) || !Array.isArray(data.links)) throw new Error("Invalid environment list");
    return data.links.map(link => {
      if (!record(link) || !nonempty(link.environmentId) || !/^[a-z0-9_-]{1,128}$/i.test(link.environmentId) ||
          !nonempty(link.status)) throw new Error("Invalid environment");
      return { id: link.environmentId, expired: link.status === "expired" };
    });
  }

  async projects(allowed: ReadonlySet<string>) {
    let cursor = 0;
    const projects = new Map<string, string>();
    for (;;) {
      const page = await this.tool("t3_project_list", { limit: 25, cursor });
      if (!record(page) || !Array.isArray(page.projects)) throw new Error("Invalid project page");
      for (const p of page.projects) {
        if (!record(p) || !nonempty(p.id) || typeof p.title !== "string") throw new Error("Invalid project");
        if (p.archivedAt || p.deletedAt) continue;
        const slug = p.title.trim().toLowerCase();
        projects.set(p.id, allowed.has(slug) ? slug : "miscellaneous");
      }
      if (page.nextCursor === null) return Object.fromEntries(projects);
      if (typeof page.nextCursor !== "number" || !Number.isSafeInteger(page.nextCursor) ||
          page.nextCursor <= cursor) throw new Error("Invalid project cursor");
      cursor = page.nextCursor;
    }
  }

  async threads(statuses?: string[], cursor?: number) {
    const result = await this.tool("t3_thread_list", {
      allProjects: true, includeSubagents: true, limit: 25, statuses, cursor,
    });
    if (!record(result) || !Array.isArray(result.threads) ||
        !(result.nextCursor === null || (typeof result.nextCursor === "number" &&
          Number.isSafeInteger(result.nextCursor) && result.nextCursor > (cursor ?? 0)))) {
      throw new Error("Invalid thread page");
    }
    const threads = result.threads.map(t => {
      if (!record(t) || !nonempty(t.threadId) || !nonempty(t.projectId) ||
          !(nonempty(t.latestRunId) || t.latestRunId === null) || !nonempty(t.status) ||
          !nonempty(t.updatedAt) || !Number.isFinite(Date.parse(t.updatedAt)) ||
          typeof t.waitingForInput !== "boolean") throw new Error("Invalid thread");
      return { thread: t.threadId, project: t.projectId, run: t.latestRunId, status: t.status,
        category: category(t.title), delegated: nonempty(t.parentThreadId),
        waiting: t.waitingForInput, updated: Date.parse(t.updatedAt),
        provider: nonempty(t.providerInstanceId) ? t.providerInstanceId : "" };
    });
    return { threads, next: result.nextCursor };
  }

  async poll(name: Topic, cursor: string | null) {
    if (this.environmentId) throw new Error("Events are local only");
    const page = await this.call("events/poll", {
      name, cursor, arguments: { includeSubagentChildren: true },
    });
    if (!record(page) || !Array.isArray(page.events) || !nonempty(page.cursor) ||
        typeof page.truncated !== "boolean" || typeof page.hasMore !== "boolean") {
      throw new Error("Invalid T3 event page");
    }
    return {
      events: page.events.map(entry => parseInput(name, entry)),
      cursor: page.cursor, truncated: page.truncated, hasMore: page.hasMore,
    };
  }

  private pending(args: object) {
    return this.tool("t3_pending_request", args);
  }

  async isPending({ threadId, requestId }: Key) {
    return (await this.pendingIds(threadId)).includes(requestId);
  }

  async pendingIds(threadId: string) {
    const result = await this.pending({ action: "list", threadId });
    if (!record(result) || !Array.isArray(result.requestIds) ||
        !result.requestIds.every(nonempty)) throw new Error("Invalid pending request list");
    return result.requestIds;
  }

  async read({ threadId, requestId }: Key) {
    const result = await this.pending({ action: "read", threadId, requestId });
    if (!record(result) || result.requestId !== requestId || !Array.isArray(result.questions)) {
      throw new Error("Invalid T3 question");
    }
    return simpleQuestion(result.questions);
  }

  async respond({ threadId, requestId }: Key, question: Question, answer: string) {
    const result = await this.pending({
      action: "respond", threadId, requestId, answers: { [question.id]: answer },
    });
    if (!record(result) || !Number.isSafeInteger(result.sequence) || Number(result.sequence) < 0) {
      throw new Error("Unconfirmed T3 response");
    }
  }
}
