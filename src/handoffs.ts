import type { DatabaseSync } from "node:sqlite";
import type { T3 } from "./t3.js";

type Assignment = {
  id: string; target: string; summary: string; state: string;
  runId?: string; notify?: boolean; deferRecovery?: boolean; previousRunId?: string;
};
type Binding = { id: string; environmentId: string; threadId: string; runId: string };

// Recognize only the canonical T3 link and the exact run returned by T3.
// Never infer a run from a title, summary, timestamp or the latest activity.
function binding(task: Assignment) {
  const link = /^\[[^\r\n]*\]\((t3-thread:\/\/v2\/[^()\s]+)\)$/.exec(task.target)?.[1] ?? task.target;
  const parts = /^t3-thread:\/\/v2\/([a-zA-Z0-9_-]{1,128})\/([a-zA-Z0-9_-][a-zA-Z0-9_:.-]*)$/.exec(link);
  const runId = task.runId ?? task.id;
  const run = /^run:thread:([^:]+):ordinal:[1-9]\d*$/.exec(runId);
  if (!parts || !run || run[1] !== encodeURIComponent(parts[2]!)) return;
  return { environmentId: parts[1]!, threadId: parts[2]!, runId };
}

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function recordTask(db: DatabaseSync, task: Assignment) {
  return transaction(db, () => {
    const bound = binding(task);
    const prior = db.prepare(`SELECT *, EXISTS(SELECT 1 FROM deferred_runs WHERE id=handoffs.id) AS deferred
      FROM handoffs WHERE id=?`).get(task.id);
    const open = ["queued", "active", "blocked"].includes(task.state);
    const register = !prior && bound && (!!task.runId || open);
    if (!prior && !register && (task.runId || task.notify !== undefined || task.deferRecovery !== undefined ||
        task.previousRunId)) return { saved: false };
    if (prior && task.notify !== undefined && prior.notify !== Number(task.notify)) return { saved: false };
    const deferred = prior?.deferred === 1;
    const defer = task.deferRecovery && !deferred;
    if (deferred && task.deferRecovery === false) return { saved: false };
    if ((defer || deferred) && (!open || task.notify === false || prior?.notify === 0 || prior?.outcome != null))
      return { saved: false };
    // Only a known continuation can advance an open assignment. Retain all
    // previous bindings so they cannot be enrolled again under new IDs.
    const advance = prior && task.runId !== undefined && task.runId !== prior.runId;
    if (task.previousRunId && (!deferred || !task.runId)) return { saved: false };
    if (advance && (!deferred || !bound || task.previousRunId !== prior.runId ||
        bound.environmentId !== prior.environmentId || bound.threadId !== prior.threadId ||
        BigInt(bound.runId.split(":").at(-1)!) <= BigInt(String(prior.runId).split(":").at(-1)!)))
      return { saved: false };
    if ((register || advance || defer) && db.prepare("SELECT 1 FROM notifications WHERE id=?").get(task.id))
      return { saved: false };
    if ((register || advance) && bound) {
      const collision = db.prepare(`SELECT 1 FROM handoffs WHERE environmentId=? AND threadId=? AND runId=?
        UNION ALL SELECT 1 FROM deferred_runs WHERE environmentId=? AND threadId=? AND runId=?
        UNION ALL SELECT 1 FROM deferred_runs WHERE runId=? AND id<>?`)
        .get(bound.environmentId, bound.threadId, bound.runId, bound.environmentId, bound.threadId, bound.runId,
          task.id, task.id);
      if (collision) return { saved: false };
    }
    const changed = db.prepare(`INSERT INTO assignments(id,target,summary,state,updated) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET summary=excluded.summary,state=excluded.state,updated=excluded.updated
      WHERE assignments.target=excluded.target AND
        (NOT EXISTS(SELECT 1 FROM handoffs WHERE id=excluded.id AND outcome IS NOT NULL)
          OR assignments.state=excluded.state)`)
      .run(task.id, task.target, task.summary, task.state, Date.now()).changes;
    if (!changed) return { saved: false };
    if (register && bound) {
      db.prepare("INSERT INTO handoffs(id,environmentId,threadId,runId,notify) VALUES(?,?,?,?,?)")
        .run(task.id, bound.environmentId, bound.threadId, bound.runId, Number(task.notify !== false));
    }
    if (advance) db.prepare("UPDATE handoffs SET runId=? WHERE id=?").run(task.runId!, task.id);
    if (defer || advance) db.prepare(`INSERT INTO deferred_runs(id,environmentId,threadId,runId)
      SELECT id,environmentId,threadId,runId FROM handoffs WHERE id=?`).run(task.id);
    return { saved: true, tracked: !!(prior || register) };
  });
}

const labels = {
  completed: "completed", failed: "failed", interrupted: "was interrupted",
  cancelled: "was cancelled", rolled_back: "was rolled back",
} as const;

function settle(db: DatabaseSync, row: Binding, status: keyof typeof labels, now: number) {
  transaction(db, () => {
    const current = db.prepare(`UPDATE handoffs SET outcome=? WHERE id=? AND outcome IS NULL
      AND environmentId=? AND threadId=? AND runId=?
      AND NOT EXISTS (SELECT 1 FROM deferred_runs WHERE id=handoffs.id) RETURNING notify`)
      .get(status, row.id, row.environmentId, row.threadId, row.runId);
    if (!current) return;
    const state = status === "interrupted" || status === "rolled_back" ? "cancelled" : status;
    db.prepare("UPDATE assignments SET state=?,updated=? WHERE id=?").run(state, now, row.id);
    if (!current.notify) return;
    const link = "https://app.t3.codes/threads/" + encodeURIComponent(row.environmentId) + "/" +
      encodeURIComponent(row.threadId);
    // The normal callback and recovery both use the assignment ID. Preserve
    // an existing richer report (including one deferred until quiet hours end).
    db.prepare(`INSERT INTO notifications(id,kind,content,created) VALUES (?,'task',?,?)
      ON CONFLICT(id) DO NOTHING`).run(row.id, "A tracked T3 run " + labels[status] + ".\n" + link, now);
  });
}

// A bounded rotating batch. Keep network waits outside write transactions.
export async function reconcile(db: DatabaseSync, sources: ReadonlyMap<string, Pick<T3, "runOutcome">>,
                                clock = Date.now) {
  const rows = db.prepare(`SELECT id,environmentId,threadId,runId FROM handoffs
    WHERE outcome IS NULL AND NOT EXISTS (SELECT 1 FROM deferred_runs WHERE id=handoffs.id)
    ORDER BY checked,rowid LIMIT 8`).all() as Binding[];
  const results = await Promise.allSettled(rows.map(async row => {
    db.prepare("UPDATE handoffs SET checked=? WHERE id=?").run(clock(), row.id);
    const api = sources.get(row.environmentId);
    if (!api) return;
    const result = await api.runOutcome(row.threadId, row.runId, row.environmentId);
    const now = clock();
    if (!result || now - result.ended < 90000) return;
    settle(db, row, result.status, now);
  }));
  if (results.some(r => r.status === "rejected")) throw new Error("Handoff checks pending");
}
