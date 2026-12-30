import { lstatSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Notice } from "./publish.js";

const kinds = {
  deployed: "Deployment verified",
  deploying: "Deployment requested",
  branch: "Release branch changed",
  build: "Live web build changed",
  os: "OS packages changed",
  reboot: "System restarted",
  pending: "Restart required",
  agents: "Agent versions changed",
  backup: "Backup restored and verified",
  credential: "Answer credential renewed",
  recovery: "Service recovered",
  failure: "Maintenance failed",
  deployFailed: "Deployment failed",
};

export function operation(value: unknown): { channel: string; notice: Notice } {
  if (!value || typeof value !== "object") throw new Error("Invalid event");
  const { kind, target, revision, count, change, verification } = value as Record<string, unknown>;
  if ([change, verification].some(s => s !== undefined &&
      (typeof s !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 .,_()+-]{0,139}$/.test(s))) ||
      typeof kind !== "string" || !Object.hasOwn(kinds, kind) ||
      typeof target !== "string" || !/^[a-z0-9][a-z0-9-]{0,59}$/i.test(target) ||
      (revision !== undefined && (typeof revision !== "string" || !/^[0-9a-f]{7,64}$/.test(revision))) ||
      (count !== undefined && (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0))) {
    throw new Error("Invalid event");
  }
  const failure = kind === "failure" || kind === "deployFailed";
  const deployment = ["deployed", "deploying", "branch", "build", "deployFailed"].includes(kind);
  return {
    channel: deployment ? "deployments" : "maintenance",
    notice: { identity: "system", title: kinds[kind as keyof typeof kinds],
      description: [target, revision && (kind === "build" ? "Build " : "Revision ") + revision.slice(0, 8),
        count !== undefined && count + " packages", change, verification && "Checked · " + verification].filter(Boolean).join(" · "),
      color: failure ? 0xf16969 : kind === "branch" || kind === "pending" || kind === "deploying" ? 0xf5bd58 : 0x38bd91 },
  };
}

// Producers atomically rename complete files into this private directory.
// Commit to the durable outbox before removing a file. Reimports are idempotent.
export function collect(directory: string, enqueue: (key: string, channel: string, n: Notice) => void) {
  let failed = false;
  for (const name of readdirSync(directory).sort()) {
    if (!/^[a-z0-9-]{1,100}\.json$/.test(name)) continue;
    try {
      const path = join(directory, name);
      const file = lstatSync(path);
      if (!file.isFile() || file.size > 2048) throw new Error("Invalid event file");
      const { channel, notice } = operation(JSON.parse(readFileSync(path, "utf8")));
      enqueue("operation:" + name, channel, notice);
      unlinkSync(path);
    } catch { failed = true; }
  }
  if (failed) throw new Error("Operation events need attention");
}
