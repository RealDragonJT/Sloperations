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

  async discover() {
    const links = await this.local.links();
    const linked = new Set(links.filter(l => !l.expired).map(l => l.id));
    const aliases = new Set(Array.from(this.members.values(), m => m.host.alias));
    for (const [id, m] of this.members) {
      if (m.automatic && !linked.has(id)) this.members.delete(id);
    }
    for (const id of linked) {
      if (this.members.has(id)) continue;
      const alias = "host-" + createHash("sha256").update(id).digest("hex").slice(0, 10);
      if (aliases.has(alias)) continue;
      aliases.add(alias);
      this.members.set(id, { host: { alias, environmentId: id }, api: new T3(this.call, id), automatic: true });
    }
    const results = await Promise.allSettled([...this.members.values()].map(async m => {
      m.host.discovered = await m.api.projects(this.allowed);
    }));
    return results.every(r => r.status === "fulfilled");
  }
}
