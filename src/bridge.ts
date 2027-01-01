import { createHash, randomUUID } from "node:crypto";
import { answer, body, ownerReply, prompt, type QuestionDiscord, type Message, type Owner } from "./discord.js";
import { Ledger, type Ticket } from "./ledger.js";
import { ResponseDenied, type Input, type Question, type T3 } from "./t3.js";
import { choiceRow, dmControls, type Action, type Panels } from "./panel.js";

export type Source = {
  t3: T3;
  panels?: Panels;
  environmentId?: string;
  // Only enable for sources whose question text may be disclosed to Discord.
  shareQuestions?: boolean;
};

function fingerprint(q: Question) {
  return createHash("sha256").update(JSON.stringify(q)).digest("hex");
}

const dmGraceMs = 120_000;

export class Bridge {
  private readonly ledger: Ledger;
  private queue = Promise.resolve();

  constructor(path: string, private readonly owner: Owner, private readonly discord: QuestionDiscord,
              private readonly sources: ReadonlyMap<string, Source>) {
    for (const name of sources.keys()) {
      if (!/^[a-z0-9_-]{1,64}$/i.test(name)) throw new Error("Use a stable machine alias");
    }
    this.ledger = new Ledger(path, owner);
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  // One bounded page per stream. Call again immediately when more is true.
  sync(machine: string) {
    return this.serial(async () => {
      const source = this.sources.get(machine);
      if (!source) throw new Error("Unknown machine");
      let more = false;
      for (const topic of ["thread.needs_input", "thread.input_resolved"] as const) {
        const page = await source.t3.poll(topic, this.ledger.cursor(machine, topic));
        this.ledger.savePage(machine, topic, page);
        more ||= page.hasMore;
      }
      await this.refreshAll(machine, source);
      // Report a checkpointed gap only once the caller can receive a successful result.
      return { more, truncated: this.ledger.takeGap(machine) };
    });
  }

  // A linked host exposes pending requests through tools, without a remote event cursor.
  reconcile(machine: string, pending: Input[]) {
    return this.serial(async () => {
      const source = this.sources.get(machine);
      if (!source) throw new Error("Unknown machine");
      // Linked approvals have no request ID. Reuse the ledger ID only during
      // one uninterrupted wait, including restarts and failed delivery retries.
      const approvals = this.ledger.active(machine).filter(t => t.kind === "approval" && t.state !== "closed");
      const events = pending.map(p => {
        if (p.kind !== "approval") return p;
        const prefix = "episode/" + encodeURIComponent(p.requestId) + "/";
        const existing = approvals.find(t => t.threadId === p.threadId &&
          (t.requestId === p.requestId || t.requestId.startsWith(prefix)));
        return { ...p, requestId: existing?.requestId ?? prefix + randomUUID() };
      });
      for (const t of approvals) {
        if (!events.some(p => p.threadId === t.threadId && p.requestId === t.requestId)) {
          this.ledger.mark(t, "closed");
        }
      }
      this.ledger.savePage(machine, "thread.needs_input", {
        events, cursor: "snapshot", truncated: false,
      });
      await this.refreshAll(machine, source);
    });
  }

  private async refreshAll(machine: string, source: Source) {
    const failed: unknown[] = [];
    for (const ticket of this.ledger.active(machine)) {
      try {
        await this.refresh(source, ticket);
      } catch (error) {
        failed.push(error);
      }
    }
    if (failed.length) throw new AggregateError(failed, "Some notifications need retry");
  }

  questionUrl(machine: string, thread: string) {
    const t = this.ledger.active(machine).find(t => t.threadId === thread && t.panel && t.state === "open");
    return t && this.sources.get(machine)?.panels?.link(t);
  }

  private async replace(t: Ticket, reason: string) {
    const content = t.machine + " · " + reason;
    if (!t.panel) return this.discord.edit(this.owner.dmChannelId, t.messageId!, { ...body(content), components: [] });
    const panels = this.sources.get(t.machine)?.panels;
    if (!panels) throw new Error("Panel route unavailable");
    await panels.close(t, content);
  }

  private async finish(t: Ticket) {
    this.ledger.mark(t, "closed");
    if (t.messageId) {
      if (t.kind === "user_input" && !t.panel && t.pendingSince !== null && !t.discordAnswer) {
        try {
          await this.discord.remove(this.owner.dmChannelId, t.messageId);
        } catch (error) {
          // The delete may already have succeeded before a crash or lost receipt.
          if ((error as { code?: number })?.code !== 10008) throw error;
        }
      } else {
        await this.replace(t, t.panel ? "Resolved in T3." : "Closed in T3. No further reply needed.");
      }
    }
    this.ledger.mark(t, "done");
  }

  private async refresh(source: Source, t: Ticket) {
    if (t.state === "closed") return this.finish(t);
    const waiting = t.kind === "user_input" && t.state === "queued" &&
      t.pendingSince !== null && Date.now() < t.pendingSince + dmGraceMs;
    // Mapped project questions still post immediately. No prompt read for a DM-only wait.
    if (waiting && !(source.panels && source.shareQuestions)) return;
    // The pending tool excludes approvals and non-question elicitations.
    if (t.kind === "user_input" && !await source.t3.isPending(t)) {
      return this.finish(t);
    }
    if (t.state === "uncertain") {
      await this.localOnly(t);
      return;
    }
    if (t.state === "open" && source.shareQuestions !== true) return this.localOnly(t);
    if (t.state !== "queued") return;
    const q = t.kind === "user_input" && source.shareQuestions === true
      ? await source.t3.read(t) : null;
    if (q && source.panels && !t.fingerprint) {
      const hash = fingerprint(q);
      const data = await source.panels.prepare(t, q, hash);
      if (data && (!t.panel || t.panel === data.panel)) {
        this.ledger.pinPanel(t, data.panel);
        const id = await source.panels.post(t, data);
        this.ledger.delivered(t, id, hash);
        return;
      }
    }
    // A lost receipt must never route a changed question to a second destination.
    if (t.panel) throw new Error("Question route or prompt changed");
    if (waiting) return;
    const components = q ? dmControls(t, q, source.environmentId) : undefined;
    const preview = q && prompt(t.machine, q, !!components);
    const hash = q && preview ? fingerprint(q) : null;
    const fallback = t.kind === "approval" ? "Review a permission request in T3."
      : "Open T3 to answer a question.";
    const content = preview ?? t.machine + " · " + fallback;
    // Reading the question or resolving a project route can take a while.
    if (t.kind === "user_input" && !await source.t3.isPending(t)) return this.finish(t);
    if (hash) this.ledger.pinDM(t, hash);
    const sent = await this.discord.send(this.owner.dmChannelId, {
      ...body(content), ...(preview && components ? { components } : {}), nonce: t.nonce, enforce_nonce: true,
    });
    // Save the receipt before any more I/O. The owner may have answered during the POST.
    const changed = sent.content !== content || (t.fingerprint && t.fingerprint !== hash);
    this.ledger.delivered(t, sent.id, changed ? null : hash);
    const posted = { ...t, messageId: sent.id };
    if (t.kind === "user_input" && !await source.t3.isPending(t)) return this.finish(posted);
    if (changed) return this.localOnly(posted);
  }

  private async localOnly(t: Ticket, reason: "check" | "denied" = "check") {
    // A still-pending request can accept a timed-out Discord answer later.
    this.ledger.markUncertain(t, reason !== "denied" && !!t.discordAnswer);
    await this.replace(t, reason === "denied"
      ? "The bridge lacks access to answer this thread. Answer in T3."
      : "Check this request in T3 before continuing.");
    this.ledger.mark(t, "local");
  }

  reply(event: Message) {
    const reply = ownerReply(this.owner, event);
    if (!reply) return Promise.resolve("ignored" as const);
    return this.respond(reply.messageId, reply.text);
  }

  interact(action: Action) {
    return this.respond(action.message, "", action);
  }

  private respond(messageId: string, text: string, action?: Action) {
    return this.serial(async () => {
      const t = this.ledger.lookup(messageId);
      if (!t || t.kind !== "user_input" || t.state !== "open") return "ignored";
      const source = this.sources.get(t.machine);
      if (source?.shareQuestions !== true) return "ignored";
      if (t.panel) {
        if (!action || action.dm || !await source.panels?.authorize(t, action)) return "ignored";
      } else if (action && (!action.dm || action.channel !== this.owner.dmChannelId ||
          action.nonce !== t.nonce || !/^pick-\d{1,2}$/.test(action.action))) return "ignored";
      if (!await source.t3.isPending(t)) {
        await this.finish(t);
        return "closed";
      }
      const q = await source.t3.read(t);
      if (!q || fingerprint(q) !== t.fingerprint) {
        await this.localOnly(t);
        return "changed";
      }
      if (action?.dm && choiceRow(t, q)?.mode !== action.dm) return "ignored";
      if (action?.action === "discuss") {
        return { question: q, link: source.panels!.link(t)! };
      }
      const pick = action?.action.match(/^pick-(\d{1,2})$/);
      const value = !action ? answer(q, text) : pick ? q.options[Number(pick[1])]?.label
        : action.action === "submit" && q.allowCustomAnswer ? action.text?.trim() : null;
      if (!value) return "invalid";
      // Commit the claim before dispatch. A timeout can mean the answer landed.
      // Never replay it or fall back to a general thread message.
      this.ledger.markUncertain(t, true);
      try {
        await source.t3.respond(t, q, value);
      } catch (error) {
        if (!(error instanceof ResponseDenied)) throw error;
        await this.localOnly(t, "denied");
        return "denied";
      }
      await this.finish(t);
      return "accepted";
    });
  }

  close() {
    return this.serial(async () => this.ledger.close());
  }
}
