export type Topic = "thread.needs_input" | "thread.input_resolved";
export type Kind = "user_input" | "approval";
export class ResponseDenied extends Error {}
export type Key = { threadId: string; requestId: string };
export type Input = Key & { kind: Kind };
export type Question = {
  id: string;
  question: string;
  options: { label: string; description: string }[];
  allowCustomAnswer: boolean;
};

// The transport owns authentication, JSON-RPC errors and MCP result decoding.
// For tools/call, return structuredContent only after checking isError.
export type Call = (method: "events/poll" | "tools/call", params: object) => Promise<unknown>;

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
  return { threadId: event.threadId, requestId: event.requestId, kind: event.kind };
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

export class T3 {
  constructor(private readonly call: Call, private readonly environmentId?: string) {}

  private tool(name: string, args: object) {
    return this.call("tools/call", { name, arguments: {
      ...args, ...(this.environmentId ? { environmentId: this.environmentId } : {}),
    } });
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
