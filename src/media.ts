import { IntakeError } from "./intake.js";
import type { Hash } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureMemory, ensureSpace, storageFailure } from "./resources.js";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

// origin is set by the bridge for forwarded files, never by a filename or caption.
export type Attachment = { id: string; filename: string; size: number; url: string; content_type?: string; origin?: string };
export type Upload = { name: string; data: Buffer; contentType: string };
export const MiB = 1024 * 1024;
export const limits = "Use PNG, JPEG, WebP, UTF-8 text/code or a text PDF. Discord controls upload sizes.";
export const discordRequestBytes = 25 * MiB;

export function checkBatch(sizes: number[]) {
  if (!sizes.length || sizes.some(s => !Number.isSafeInteger(s) || s <= 0)) throw new Error(limits);
}

function mime(header?: string | null) {
  const value = header?.split(";")[0]?.trim().toLowerCase();
  if (value === "image/jpg" || value === "image/pjpeg") return "image/jpeg";
  if (value === "image/x-png") return "image/png";
  return value;
}

export function format(name: string, ...headers: (string | null | undefined)[]) {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  const type = /^(?:jpg|jpeg)$/.test(ext) ? "image/jpeg"
    : /^(?:png|webp)$/.test(ext) ? "image/" + ext
    : ext === "pdf" ? "application/pdf"
    : /^(?:txt|md|csv|json|jsonl|log|yaml|yml|toml|xml|css|html|js|jsx|ts|tsx|mjs|py|rs|go|java|cs|cpp|c|h|sql|sh|ps1)$/.test(ext)
      ? "text/plain" : null;
  if (!type || headers.map(mime).some(h => h && h !== type && h !== "application/octet-stream" &&
      !(type === "text/plain" && /^(?:text\/|application\/(?:json|xml|javascript|x-|yaml))/.test(h)))) throw new Error(limits);
  return type;
}

// Unverified labels help the agent pick a tool. They never gate access. Either
// an audio name or an audio MIME is enough to keep the original off uploaders.
export function label(file: Attachment) {
  const ext = /\.([a-z0-9]{1,16})$/i.exec(String(file.filename ?? ""))?.[1]?.toLowerCase();
  const declared = mime(typeof file.content_type === "string" ? file.content_type : null);
  const type = declared && /^[a-z0-9.+-]{1,60}\/[a-z0-9.+-]{1,60}$/.test(declared) ? declared : "application/octet-stream";
  if (type.startsWith("audio/")) return { ext, type };
  if (type === "application/ogg" || /^(?:mp3|m4a|m4b|wav|flac|ogg|oga|opus|aac|wma|aif|aiff|amr|mka|weba)$/.test(ext ?? ""))
    return { ext, type: "audio/*" };
  if (!type.startsWith("video/") && /^(?:mp4|m4v|mov|webm)$/.test(ext ?? "")) return { ext, type: "video/*" };
  return { ext, type };
}

// live is asked again for every chunk, so withdrawn access also stops a transfer.
export type Limits = { most?: number; live?: () => boolean; signal?: AbortSignal; hash?: Hash };

// Stream one attachment to a private path. Never log URL, response body, filenames or fetch
// exceptions. Gateway metadata alone selects the CDN endpoint. Redirects never receive a signed
// query. Names, types and sizes are labels, so they cannot fail a completed download.
export async function download(file: Attachment, channel: string, path: string, request = fetch,
                               { most = Infinity, live = () => true, signal, hash }: Limits = {}) {
  if (typeof file?.url !== "string" || !URL.canParse(file.url)) throw new IntakeError("address");
  const url = new URL(file.url);
  const match = /^\/attachments\/(\d{15,22})\/(\d{15,22})\/[^/]+$/.exec(url.pathname);
  if (url.origin !== "https://cdn.discordapp.com" || url.username || url.password || url.hash ||
      !match || match[1] !== channel || match[2] !== file.id || /%2f|%5c/i.test(url.pathname)) throw new IntakeError("address");
  const controller = new AbortController();
  // Bound stalls, not the total duration of a progressing download.
  const idle = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await request(url, { redirect: "error", credentials: "omit",
      headers: { "accept-encoding": "identity" }, signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal });
    const reader = response.body?.getReader();
    try {
      if (response.status !== 200 || response.redirected) throw new IntakeError("download", response.status);
      // Only the transport's own framing can show that bytes are missing.
      const encoding = response.headers.get("content-encoding")?.toLowerCase();
      const length = response.headers.get("content-length");
      const expected = (!encoding || encoding === "identity") && /^\d+$/.test(length ?? "") ? Number(length) : undefined;
      if ((expected ?? 0) > most) throw new IntakeError("size");
      const folder = dirname(path);
      ensureSpace(folder, expected ?? 0);
      const fd = await open(path, "wx", 0o600).catch(e => { throw storageFailure(e); });
      let bytes = 0;
      try {
        while (reader) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value.length) continue;
          idle.refresh();
          bytes += value.length;
          if (bytes > most) throw new IntakeError("size");
          if (!live()) throw new IntakeError("expired");
          hash?.update(value);
          if (expected !== undefined && bytes > expected) throw new IntakeError("length");
          ensureSpace(folder, value.length);
          await fd.writeFile(value).catch(e => { throw storageFailure(e); });
        }
        if (expected !== undefined && bytes !== expected) throw new IntakeError("length");
      } finally { await fd.close().catch(e => { throw storageFailure(e); }); }
      return bytes;
    } finally { await reader?.cancel().catch(() => {}); }
  } catch (e) {
    throw e instanceof IntakeError ? e : new IntakeError(controller.signal.aborted ? "timeout" : "download");
  } finally { clearTimeout(idle); }
}

// Choose a preview from content, never from the name or declared type.
export function sniff(data: string | Buffer) {
  const head = typeof data === "string" ? edge(data, 12) : data.subarray(0, 12);
  if (head.subarray(0, 3).toString("hex") === "ffd8ff") return "image/jpeg";
  if (head.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "image/png";
  if (head.toString("latin1", 0, 4) === "RIFF" && head.toString("latin1", 8) === "WEBP") return "image/webp";
  if (head.toString("latin1", 0, 5) === "%PDF-") return "application/pdf";
  return undefined;
}

function edge(path: string, bytes: number, tail = false) {
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(bytes);
    const n = readSync(fd, b, 0, bytes, tail ? Math.max(0, statSync(path).size - bytes) : 0);
    return b.subarray(0, n);
  } finally { closeSync(fd); }
}

export async function extractPdf(path: string, dest: string) {
  if (edge(path, 5).toString() !== "%PDF-" || !/%%EOF\s*$/.test(edge(path, 64, true).toString()))
    throw new IntakeError("document");
  ensureMemory(statSync(path).size * 4);
  const heap = Math.floor(process.availableMemory() / MiB / 4);
  await new Promise<void>((resolve, reject) => {
    execFile(process.execPath, ["--max-old-space-size=" + heap,
      fileURLToPath(new URL("./pdf-text.js", import.meta.url)), path, dest],
      { env: {}, timeout: 120000, windowsHide: true }, err => {
        if (!err) return resolve();
        reject(new IntakeError(err.code === 2 ? "disk" : err.killed ? "timeout" : err.signal ? "memory" : "document"));
      });
  });
}

export const invalidText = /[\x00-\x08\x0b\x0e-\x1f]/;

export function sensitive(text: string) {
  // Start at the separator instead of retrying a long, overlapping prefix at
  // every byte in large files. A longer first segment still contains this suffix.
  if (/\.(?<=[\w-]{23}\.)[\w-]{6}\.[\w-]{25,}/.test(text)) return true;
  return /-----BEGIN [\w ]*PRIVATE KEY|(?:password|passwd|api[_-]?key|secret|token)["']?\s*[:=]\s*\S|authorization\s*:|(?:github_pat_|gh[pousr]_|sk-|AKIA)[\w-]{14,}|(?:cdn\.discordapp\.com|media\.discordapp\.net)\/(?:ephemeral-)?attachments\/|discord(?:app)?\.com\/api\/webhooks\/|[?&](?:signature|x-amz-signature|sig|token)=/i.test(text);
}

export async function preview(data: string | Buffer, type: string, outgoing: boolean) {
  if (sniff(data) !== type) throw new Error();
  const end = typeof data === "string" ? edge(data, 12, true) : data.subarray(-12);
  if (type === "image/png" && end.toString("hex") !== "0000000049454e44ae426082") throw new Error();
  const { default: sharp } = await import("sharp");
  // libvips otherwise keeps private file handles open beyond token cleanup on Windows.
  sharp.cache(false);
  const image = sharp(data, { limitInputPixels: false, failOn: "warning", sequentialRead: true });
  const info = await image.metadata();
  if ("image/" + info.format !== type || (info.pages ?? 1) > 1) throw new Error();
  // Leave room for the rest of the host and two working RGBA rasters.
  ensureMemory(info.width * info.height * 8);
  if (outgoing && (info.exif || info.xmp || info.iptc || info.comments?.length)) throw new Error();
  return image.rotate().resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
    .flatten({ background: "white" }).jpeg({ quality: 85 }).toBuffer();
}

// Only pixels survive. Comments and every other kind of metadata are left behind.
export async function cleanImage(data: Buffer): Promise<Buffer<ArrayBuffer>> {
  const { default: sharp } = await import("sharp");
  const image = sharp(data, { limitInputPixels: false });
  const { format } = await image.metadata();
  return Buffer.from(await (format === "png" ? image.png() : format === "webp" ? image.webp({ quality: 92 }) : image.jpeg({ quality: 92 })).toBuffer());
}

// Outbound snapshots are individually bounded by Discord's transport.
export async function validate(data: Buffer, type: string, outgoing: boolean) {
  checkBatch([data.length]);
  if (outgoing && type !== "text/plain" && sensitive(data.toString("latin1"))) throw new Error();
  if (type.startsWith("image/")) {
    const jpeg = await preview(data, type, outgoing);
    return outgoing ? { data, type } : { data: jpeg, type: "image/jpeg" };
  }
  let text = data;
  if (type === "application/pdf") {
    if (outgoing && /\/(?:JavaScript|JS|EmbeddedFile|Launch|OpenAction|RichMedia)\b/.test(data.toString("latin1")))
      throw new Error();
    const dir = await mkdtemp(join(tmpdir(), "slop-pdf-"));
    try {
      const path = join(dir, "source");
      await writeFile(path, data, { mode: 0o600 });
      await extractPdf(path, path + ".text");
      ensureMemory(statSync(path + ".text").size * 4);
      text = await readFile(path + ".text");
    } finally { await rm(dir, { recursive: true, force: true }); }
  } else if (type !== "text/plain" || data.subarray(0, 5).toString() === "%PDF-") throw new Error();
  const decoded = new TextDecoder("utf8", { fatal: true }).decode(text);
  if (!decoded.trim() || invalidText.test(decoded) || (outgoing && sensitive(decoded))) throw new Error();
  return outgoing ? { data, type } : { data: text, type: "text/plain" };
}
