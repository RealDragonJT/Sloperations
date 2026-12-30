import { ResponseDenied, type Progress, type Sent, type T3 } from "./t3.js";

export type TurnApi = Pick<T3, "queueDM" | "steerDM" | "progress" | "waitRun">;
type Clock = { pace?: number; missing?: number };
type Entry = Sent & {
  alone: boolean;
  answered?: () => Promise<boolean>;
  covered: Entry[];
  queued: string; // Its original run. T3 cancels this when the message is steered.
  cancelled: boolean;
  steered: boolean; // Accepted, but not in any run right now.
  send: (text: string) => Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
};

const finished = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);

// Follows each owner DM by message ID, because T3 can move a message to another
// run. A follow-up may join only the run of the DM it follows. Everything else
// keeps its own queued turn. Runs in memory only.
export class Turns {
  private waiting: Entry[] = [];
  private queued = new Set<string>();
  private loop: Promise<void> | undefined;
  private stopping = false;
  private readonly pace: number;
  private readonly missing: number;
  deliveredAt = 0;

  constructor(private api: TurnApi, private reply: (thread: string, run: string) => Promise<string>,
              private report: (reason: string) => void = () => {}, clock: Clock = {}) {
    this.pace = clock.pace ?? 2000;
    this.missing = clock.missing ?? 60_000;
  }

  private sleep(ms: number) { return new Promise<void>(resolve => setTimeout(resolve, ms)); }

  // Read directly. Starting the CLI for each DM can outlast a short turn.
  check(thread: string) { return this.api.progress(thread); }

  // T3 can continue a run under a new ID after a restart. The wait follows it.
  async ended(thread: string, run: string) {
    const wait = await this.api.waitRun(thread, run, this.pace);
    return !wait.timedOut && finished.has(wait.status);
  }

  owns(run: string) { return this.queued.has(run); }

  // Set only when nothing is running, queued or waiting for an answer.
  async quiet(thread: string) {
    const page = await this.api.progress(thread);
    if (this.active || page.active || page.pending || [...page.runs.values()].some(r => !finished.has(r.status))) return;
    return { latest: Math.max(0, ...[...page.runs.values()].map(r => r.ordinal)) };
  }

  get active() { return this.loop !== undefined; }

  // Queue first, so losing any later race leaves the message as its own turn.
  // Rejects with ResponseDenied only when T3 certainly did not take it.
  async submit(thread: string, id: string, prompt: string, alone: boolean, send: Entry["send"], live?: () => boolean,
               answered?: Entry["answered"]) {
    const sent = await this.queue(thread, id, prompt, live);
    this.queued.add(sent.runId);
    if (this.queued.size > 100) this.queued.delete(this.queued.values().next().value!);
    let entry!: Entry;
    const done = new Promise<void>((resolve, reject) => {
      entry = { ...sent, answered, covered: [], queued: sent.runId, alone, cancelled: false, steered: false, send, resolve, reject };
    });
    done.catch(() => {});
    this.waiting.push(entry);
    this.loop ??= this.drain(thread);
    return { done };
  }

  private async queue(thread: string, id: string, prompt: string, live = () => true) {
    let unclear = false;
    for (let attempt = 0; ; attempt++) {
      if (!live()) throw new Error("Withdrawn before T3 confirmed it");
      // The Discord ID makes a repeat return the first receipt.
      try { return await this.api.queueDM(thread, id, prompt); }
      catch (error) {
        if (error instanceof ResponseDenied && unclear) throw new Error("Unconfirmed owner DM");
        if (error instanceof ResponseDenied || attempt === 3) throw error;
        unclear = true;
        await this.sleep(this.pace * 2 ** attempt);
      }
    }
  }

  private async drain(thread: string) {
    while (this.waiting.length && !this.stopping) {
      const head = this.waiting.shift()!;
      try { await this.follow(thread, head); head.resolve(); }
      catch (error) { head.reject(error); }
      finally { for (const entry of head.covered) entry.resolve(); }
    }
    if (this.waiting.length) this.report("Owner DM replies left in T3 at shutdown: " + this.waiting.length);
    for (const entry of this.waiting.splice(0)) entry.resolve();
    // Clear this with the last check above. A later message must start a new loop.
    this.loop = undefined;
  }

  // Tolerate a short T3 restart.
  private async retry<T>(read: () => Promise<T>) {
    for (let attempt = 0; ; attempt++) {
      try { return await read(); }
      catch (error) {
        if (attempt === 30 || this.stopping) throw error;
        await this.sleep(Math.min(10_000, this.pace * 2 ** attempt));
      }
    }
  }

  private page(thread: string, head: Entry) { return this.retry(() => this.read(thread, head)); }

  // A busy run can push a steered message off the newest page. Look further
  // back before treating it as moved.
  private async read(thread: string, head: Entry) {
    const page = await this.api.progress(thread);
    const seek = [head, ...this.waiting].filter(entry => {
      entry.cancelled ||= page.runs.get(entry.queued)?.status === "cancelled";
      return entry.cancelled && !page.messages.has(entry.messageId);
    });
    return seek.length ? this.api.progress(thread, seek.map(entry => entry.messageId)) : page;
  }

  private look(thread: string, head: Entry, run: string, settled = false) {
    return this.retry(async () => {
      const started = Date.now();
      const wait = await this.api.waitRun(thread, run, this.pace, settled);
      const page = await this.read(thread, head);
      const ended = !wait.timedOut && finished.has(wait.status);
      // A wait can return early while a question is open. Never spin on it.
      if (!ended) await this.sleep(Math.max(0, this.pace - (Date.now() - started)));
      return { wait, page, ended };
    });
  }

  private locate(entry: Entry, page: Progress) {
    const item = page.messages.get(entry.messageId);
    entry.runId = item?.runId ?? entry.queued;
    entry.cancelled ||= page.runs.get(entry.queued)?.status === "cancelled";
    entry.steered = !item && entry.cancelled;
    return item;
  }

  private async follow(thread: string, head: Entry) {
    // A late steer reappears under a new run once that run starts.
    for (const start = Date.now(); head.steered;) {
      const page = await this.page(thread, head);
      this.locate(head, page);
      if (!head.steered) break;
      if (this.stopping) return this.left();
      if (Date.now() - start > this.missing && page.active === undefined) throw new Error("Owner DM not found");
      await this.sleep(this.pace);
    }
    // T3 can continue a run under a new ID after a restart.
    const runs = new Set([head.runId]);
    for (let run = head.runId; ;) {
      const { wait, page, ended } = await this.look(thread, head, run);
      runs.add(run = wait.runId);
      if (!ended) {
        if (this.stopping) return this.left();
        if (page.runs.get(run)?.status === "running" && !page.pending) await this.steer(thread, run, runs, head, page);
        continue;
      }
      await this.absorb(thread, head, runs, wait.status);
      if (wait.status !== "completed") throw new Error("No coordinator reply");
      // Only the newest DM the coordinator actually read can opt out of
      // the automatic reply. A queued or unread steer owns a separate turn.
      const latest = head.covered.at(-1) ?? head;
      if (await latest.answered?.()) {
        this.deliveredAt = Date.now();
        return;
      }
      const result = await this.settle(thread, head, run);
      if (await latest.answered?.()) return;
      const text = await this.retry(() => this.reply(thread, result));
      if (!text.trim()) throw new Error("No coordinator reply");
      await latest.send(text);
      this.deliveredAt = Date.now();
      return;
    }
  }

  private left() { this.report("Owner DM reply left in T3 at shutdown"); }

  // Preserve order. Stop at the first message that has to wait.
  private async steer(thread: string, run: string, runs: Set<string>, head: Entry, page: Progress) {
    if (head.alone) return;
    for (const entry of [...this.waiting]) {
      const item = this.locate(entry, page);
      if (item && runs.has(item.runId)) {
        if (item.read) this.cover(head, entry);
        continue;
      }
      if (entry.alone || entry.steered || item) return;
      try { await this.api.steerDM(thread, entry.runId, run); }
      catch { return; } // The next page shows whether it joined.
    }
  }

  private cover(head: Entry, entry: Entry, error?: Error) {
    this.waiting.splice(this.waiting.indexOf(entry), 1);
    if (error) entry.reject(error);
    else head.covered.push(entry);
  }

  // After the run ends, only messages it actually read share its reply.
  // T3 gives an unread one a new run. Wait for that move before going on.
  private async absorb(thread: string, head: Entry, runs: Set<string>, status: string) {
    for (const start = Date.now(); ;) {
      const page = await this.page(thread, head);
      const moving: Entry[] = [];
      for (const entry of [...this.waiting]) {
        const item = this.locate(entry, page);
        if (!item || !runs.has(item.runId)) continue;
        // Stopping a run drops its unread steers. Any other ending moves them.
        if (item.read || status === "interrupted") this.cover(head, entry);
        else moving.push(entry);
      }
      if (!moving.length || this.stopping) return;
      if (Date.now() - start > this.missing) {
        // Report these without holding back the reply that did finish.
        for (const entry of moving) this.cover(head, entry, new Error("Owner DM not confirmed"));
        return;
      }
      await this.sleep(this.pace);
    }
  }

  // Keep one final reply when delegated work outlives the run. Any newer
  // message ends the wait, so its answer is never mistaken for this one.
  private async settle(thread: string, head: Entry, run: string) {
    let outlived = false;
    for (let grace = 0; ;) {
      const { wait, page } = await this.look(thread, head, run, true);
      const own = page.runs.get(run);
      const later = own ? [...page.runs].filter(([, r]) => r.ordinal > own.ordinal) : [];
      if (!own || this.stopping || this.waiting.length || page.pending ||
          [...page.messages.values()].some(m => later.some(([id]) => id === m.runId))) return run;
      if (!wait.timedOut) {
        const woken = later.find(([id]) => id === wait.resultRunId);
        if (woken?.[1].status === "completed") return woken[0];
        if (woken || !outlived) return run;
        if (!later.some(([, r]) => !finished.has(r.status)) && grace++ * this.pace >= 10_000) return run;
        await this.sleep(this.pace);
      } else outlived = true;
    }
  }

  async close() {
    this.stopping = true;
    await this.loop;
  }
}
