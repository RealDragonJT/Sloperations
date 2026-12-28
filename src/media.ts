import { IntakeError } from "./intake.js";
import { probeVideo } from "./video.js";
import { createReadStream, closeSync, openSync, readSync, statSync } from "node:fs";
import { mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ensureMemory, ensureSpace, storageFailure } from "./resources.js";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

export type Attachment = { id: string; filename: string; size: number; url: string; content_type?: string };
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
  if (value === "audio/x-wav") return "audio/wav";
  if (value === "audio/x-m4a") return "audio/mp4";
  if (value === "audio/x-flac") return "audio/flac";
  if (value === "audio/mp3") return "audio/mpeg";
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

export function incoming(file: Attachment, video: boolean) {
  const ext = /\.([a-z0-9]+)$/i.exec(file.filename)?.[1]?.toLowerCase();
  const declared = mime(file.content_type);
  const audio = new Map([["mp3", "mpeg"], ["m4a", "mp4"], ["wav", "wav"], ["flac", "flac"],
    ["ogg", "ogg"], ["oga", "ogg"], ["opus", "ogg"]]);
  if (ext && audio.has(ext)) {
    if (!video) throw new IntakeError("videoDisabled");
    return "audio/" + audio.get(ext);
  }
  if (ext && ["mp4", "mov", "m4v", "webm"].includes(ext)) {
    if (!video) throw new IntakeError("videoDisabled");
    return ext === "webm" ? "video/webm" : ext === "mov" ? "video/quicktime" : "video/mp4";
  }
  // Clipboard uploads may lack an extension. Require a specific image MIME
  // and confirm both the CDN metadata and the actual decoded format.
  if (!ext && declared && /^image\/(?:png|jpeg|webp)$/.test(declared)) return declared;
  try { return format(file.filename); } catch { throw new IntakeError("unsupported"); }
}

function verifyType(file: Attachment, type: string, header?: string | null) {
  const value = mime(header);
  if (!value || value === "application/octet-stream" || value === type) return;
  if (type === "text/plain") {
    try { format(file.filename, value); return; } catch { /* mismatch */ }
  }
  if (type === "video/mp4" && value === "video/x-m4v") return;
  throw new IntakeError("mismatch");
}

// Never log URL, response body, filenames or fetch exceptions. Gateway metadata
// alone selects the CDN endpoint. Redirects never receive a signed query.
export async function download(file: Attachment, channel: string, request = fetch, video = false, dest?: string) {
  const type = incoming(file, video);
  const image = type.startsWith("image/");
  if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new IntakeError("empty");
  if (!URL.canParse(file.url)) throw new IntakeError("address");
  const url = new URL(file.url);
  const match = /^\/attachments\/(\d{15,22})\/(\d{15,22})\/[^/]+$/.exec(url.pathname);
  if (url.origin !== "https://cdn.discordapp.com" || url.username || url.password || url.hash ||
      !match || match[1] !== channel || match[2] !== file.id || /%2f|%5c/i.test(url.pathname)) throw new IntakeError("address");
  verifyType(file, type, file.content_type);
  const temporary = dest ? undefined : await mkdtemp(join(tmpdir(), "slop-"));
  const path = dest ?? join(temporary!, "input");
  try {
    const sourceBytes = await transfer(file, url, path, type, image, request);
    try {
      if (image) return { data: await preview(path, type, false), type: "image/jpeg", sourceBytes };
      if (type.startsWith("video/") || type.startsWith("audio/")) {
        return { type, video: await probeVideo(path, type), sourceBytes, data: null };
      }
      if (type === "application/pdf") {
        await extractPdf(path);
        await rename(path + ".text", path);
      }
      await validateText(path);
      return { type: "text/plain", sourceBytes, data: null };
    } catch (e) {
      if (e instanceof IntakeError) throw e;
      throw new IntakeError(image ? "image" : /^(video|audio)\//.test(type) ? "videoInvalid" : "document");
    }
  } finally {
    await rm(path + ".text", { force: true });
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

async function transfer(file: Attachment, url: URL, path: string, type: string, image: boolean, request: typeof fetch) {
  const controller = new AbortController();
  // Bound stalls, not the total duration of a progressing download.
  const idle = setTimeout(() => controller.abort(), 45000);
  try {
    const response = await request(url, { redirect: "error", credentials: "omit",
      headers: { "accept-encoding": "identity" }, signal: controller.signal });
    const reader = response.body?.getReader();
    try {
      if (response.status !== 200 || response.redirected || !reader) throw new IntakeError("download", response.status);
      const length = response.headers.get("content-length");
      const encoding = response.headers.get("content-encoding")?.toLowerCase();
      const expected = (!encoding || encoding === "identity") && length !== null ? Number(length) : undefined;
      if (expected !== undefined && (!Number.isSafeInteger(expected) || expected <= 0 || (!image && expected !== file.size)))
        throw new IntakeError("length");
      verifyType(file, type, response.headers.get("content-type"));
      const exact = image ? expected : file.size;
      const folder = dirname(path);
      ensureSpace(folder, exact ?? 0);
      const fd = await open(path, "wx", 0o600).catch(e => { throw storageFailure(e); });
      let bytes = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value.length) continue;
          idle.refresh();
          bytes += value.length;
          if (exact !== undefined && bytes > exact) throw new IntakeError("length");
          ensureSpace(folder, value.length);
          await fd.writeFile(value).catch(e => { throw storageFailure(e); });
        }
        if (!bytes || (exact !== undefined && bytes !== exact)) throw new IntakeError("length");
        return bytes;
      } finally { await fd.close(); }
    } finally { await reader?.cancel().catch(() => {}); }
  } catch (e) {
    throw e instanceof IntakeError ? e : new IntakeError(controller.signal.aborted ? "timeout" : "download");
  } finally { clearTimeout(idle); }
}

function edge(path: string, bytes: number, tail = false) {
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(bytes);
    const n = readSync(fd, b, 0, bytes, tail ? Math.max(0, statSync(path).size - bytes) : 0);
    return b.subarray(0, n);
  } finally { closeSync(fd); }
}

async function extractPdf(path: string) {
  if (edge(path, 5).toString() !== "%PDF-" || !/%%EOF\s*$/.test(edge(path, 64, true).toString()))
    throw new IntakeError("document");
  ensureMemory(statSync(path).size * 4);
  const heap = Math.floor(process.availableMemory() / MiB / 4);
  await new Promise<void>((resolve, reject) => {
    execFile(process.execPath, ["--max-old-space-size=" + heap,
      fileURLToPath(new URL("./pdf-text.js", import.meta.url)), path, path + ".text"],
      { env: {}, timeout: 120000, windowsHide: true }, err => {
        if (!err) return resolve();
        reject(new IntakeError(err.code === 2 ? "disk" : err.killed ? "timeout" : err.signal ? "memory" : "document"));
      });
  });
}

const invalidText = /[\x00-\x08\x0b\x0e-\x1f]/;
async function validateText(path: string) {
  if (edge(path, 5).toString() === "%PDF-") throw new Error();
  const decoder = new TextDecoder("utf8", { fatal: true });
  let readable = false;
  for await (const chunk of createReadStream(path)) {
    const text = decoder.decode(chunk, { stream: true });
    if (invalidText.test(text)) throw new Error();
    if (text.trim()) readable = true;
  }
  decoder.decode();
  if (!readable) throw new Error();
}

export function sensitive(text: string) {
  // Start at the separator instead of retrying a long, overlapping prefix at
  // every byte in large files. A longer first segment still contains this suffix.
  if (/\.(?<=[\w-]{23}\.)[\w-]{6}\.[\w-]{25,}/.test(text)) return true;
  return /-----BEGIN [\w ]*PRIVATE KEY|(?:password|passwd|api[_-]?key|secret|token)["']?\s*[:=]\s*\S|authorization\s*:|(?:github_pat_|gh[pousr]_|sk-|AKIA)[\w-]{14,}|(?:cdn\.discordapp\.com|media\.discordapp\.net)\/attachments\/|discord(?:app)?\.com\/api\/webhooks\/|[?&](?:signature|x-amz-signature|sig|token)=/i.test(text);
}

async function preview(data: string | Buffer, type: string, outgoing: boolean) {
  const head = typeof data === "string" ? edge(data, 12) : data.subarray(0, 12);
  if (type === "image/jpeg" && head.readUIntBE(0, 3) !== 0xffd8ff ||
      type === "image/png" && head.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
      type === "image/webp" && (head.toString("latin1", 0, 4) !== "RIFF" || head.toString("latin1", 8) !== "WEBP"))
    throw new Error();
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
      await extractPdf(path);
      ensureMemory(statSync(path + ".text").size * 4);
      text = await readFile(path + ".text");
    } finally { await rm(dir, { recursive: true, force: true }); }
  } else if (type !== "text/plain" || data.subarray(0, 5).toString() === "%PDF-") throw new Error();
  const decoded = new TextDecoder("utf8", { fatal: true }).decode(text);
  if (!decoded.trim() || invalidText.test(decoded) || (outgoing && sensitive(decoded))) throw new Error();
  return outgoing ? { data, type } : { data: text, type: "text/plain" };
}
