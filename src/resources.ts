import { totalmem } from "node:os";
import { statfsSync } from "node:fs";
import { IntakeError } from "./intake.js";

// Keep filesystem headroom for the OS, database journal and concurrent writes.
export function ensureSpace(folder: string, growth: number) {
  const { bavail, blocks, bsize } = statfsSync(folder);
  const reserve = Math.min(blocks * bsize * 0.05, totalmem() / 8);
  if (growth > bavail * bsize - reserve) throw new IntakeError("disk");
}

export function ensureMemory(workingBytes: number) {
  if (workingBytes > process.availableMemory() / 2) throw new IntakeError("memory");
}

export function storageFailure(error: unknown) {
  if (error instanceof IntakeError) return error;
  const code = (error as NodeJS.ErrnoException)?.code;
  return new IntakeError(code === "ENOSPC" || code === "EDQUOT" ? "disk" : "storage");
}
