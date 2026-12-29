import { createHash } from "node:crypto";
import type { Machine } from "./routing.js";
import { T3, type Call } from "./t3.js";

export type Member = { host: Machine; api: T3; automatic: boolean };

// Only directly linked environments may join. Never inherit a machine's
// question policy from a matching name or a discovered project.
export class Fleet {
  readonly members = new Map<string, Member>();
  private allowed: Set<string>;

  constructor(private local: T3, private call: Call, configured: Member[], channels: string[]) {
    this.allowed = new Set(channels.filter(s => /^[a-z0-9][a-z0-9-]{0,79}$/.test(s)));
    for (const item of configured) this.members.set(item.host.environmentId, item);
  }

  async discover(reconcile?: (hosts: Machine[]) => void) {
    const links = await this.local.links();
    const linked = new Set(links.filter(l => !l.expired).map(l => l.id));
    const next = new Map([...this.members].filter(([id, m]) => !m.automatic || linked.has(id)));
    const aliases = new Set(Array.from(next.values(), m => m.host.alias));
    for (const id of linked) {
      if (next.has(id)) continue;
      const alias = "host-" + createHash("sha256").update(id).digest("hex").slice(0, 10);
      if (aliases.has(alias)) continue;
      aliases.add(alias);
      next.set(id, { host: { alias, environmentId: id, statusOnly: true }, api: new T3(this.call, id), automatic: true });
    }
    const results = await Promise.allSettled([...next.values()].map(async m => {
      m.host.discovered = await m.api.projects(this.allowed);
    }));
    // A failed link lookup is never an empty inventory. Persist retirements
    // before dropping any members from the polling set.
    reconcile?.([...next.values()].map(m => m.host));
    this.members.clear();
    for (const [id, m] of next) this.members.set(id, m);
    return results.every(r => r.status === "fulfilled");
  }
}
