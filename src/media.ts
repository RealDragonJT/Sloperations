import { IntakeError } from "./intake.js";
import { maxVideoBytes, probeVideo, type VideoInfo } from "./video.js";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

export type Attachment = { id: string; filename: string; size: number; url: string; content_type?: string };
export type Upload = { name: string; data: Buffer; contentType: string };
export const MiB = 1024 * 1024;
export const limits = "Up to 4 files, 8 MiB total. Use PNG, JPEG, WebP, UTF-8 text/code (512 KiB), or a text PDF (50 pages).";

export function checkBatch(sizes: number[]) {
  if (!sizes.length || sizes.length > 4 || sizes.some(s => !Number.isSafeInteger(s) || s <= 0) ||
      sizes.reduce((a, b) => a + b, 0) > 8 * MiB) throw new Error(limits);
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

export function incoming(file: Attachment, video: boolean) {
  const ext = /\.([a-z0-9]+)$/i.exec(file.filename)?.[1]?.toLowerCase();
  const declared = mime(file.content_type);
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
export async function download(file: Attachment, channel: string, request = fetch, video = false, remaining = 8 * MiB):
    Promise<{ data: Buffer; type: string; sourceBytes: number; video?: VideoInfo }> {
  const type = incoming(file, video);
  const clip = type.startsWith("video/");
  const image = type.startsWith("image/");
  const limit = clip ? maxVideoBytes : Math.min(remaining, 8 * MiB);
  if (!Number.isSafeInteger(file.size) || file.size <= 0) throw new IntakeError("empty");
  if (limit <= 0 || (!image && file.size > limit)) throw new IntakeError(clip ? "videoLimit" : "size");
  if (type === "text/plain" && file.size > MiB / 2) throw new IntakeError("textSize");
  if (!URL.canParse(file.url)) throw new IntakeError("address");
  const url = new URL(file.url);
  const path = /^\/attachments\/(\d{15,22})\/(\d{15,22})\/[^/]+$/.exec(url.pathname);
  if (url.origin !== "https://cdn.discordapp.com" || url.username || url.password || url.hash ||
      !path || path[1] !== channel || path[2] !== file.id || /%2f|%5c/i.test(url.pathname)) throw new IntakeError("address");
  verifyType(file, type, file.content_type);
  let data: Buffer;
  try {
    const response = await request(url, { redirect: "error", credentials: "omit",
      headers: { "accept-encoding": "identity" }, signal: AbortSignal.timeout(clip ? 45000 : 15000) });
    const reader = response.body?.getReader();
    try {
      if (response.status !== 200 || response.redirected || !reader) throw new IntakeError("download", response.status);
      const length = response.headers.get("content-length");
      const encoding = response.headers.get("content-encoding")?.toLowerCase();
      // Discord's image size can differ from the CDN representation. Fetch
      // decodes compressed bodies, so only identity lengths describe our bytes.
      const expected = (!encoding || encoding === "identity") && length !== null ? Number(length) : undefined;
      if (expected !== undefined) {
        if (!Number.isSafeInteger(expected) || expected <= 0 || (!image && expected !== file.size))
          throw new IntakeError("length");
        if (expected > limit) throw new IntakeError("size");
      }
      verifyType(file, type, response.headers.get("content-type"));
      data = Buffer.alloc(image ? expected ?? limit : file.size);
      let offset = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (offset + value.length > data.length)
          throw new IntakeError(image && offset + value.length > limit ? "size" : "length");
        data.set(value, offset);
        offset += value.length;
      }
      if (image && expected === undefined) data = data.subarray(0, offset);
      else if (offset !== data.length) throw new IntakeError("length");
    } finally { await reader?.cancel().catch(() => {}); }
  } catch (e) { throw e instanceof IntakeError ? e : new IntakeError("download"); }
  try {
    if (clip) return { data, type, sourceBytes: data.length, video: await probeVideo(data, type) };
    // Sharp can decode PNGs missing the final IEND chunk.
    if (type === "image/png" && data.subarray(-12).toString("hex") !== "0000000049454e44ae426082")
      throw new IntakeError("image");
    return { ...await validate(data, type, false), sourceBytes: data.length };
  } catch (e) {
    if (e instanceof IntakeError) throw e;
    throw new IntakeError(clip ? "videoInvalid" : type.startsWith("image/") ? "image" : "document");
  }
}

function pdfText(data: Buffer) {
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile(process.execPath, ["--max-old-space-size=128",
      fileURLToPath(new URL("./pdf-text.js", import.meta.url))],
      { env: {}, timeout: 10000, windowsHide: true, maxBuffer: MiB / 2, encoding: "buffer" },
      (err, out) => err || !out.length ? reject(new Error()) : resolve(out));
    child.stdin?.on("error", () => reject(new Error()));
    child.stdin?.end(data);
  });
}

export function sensitive(text: string) {
  return /-----BEGIN [\w ]*PRIVATE KEY|(?:password|passwd|api[_-]?key|secret|token)["']?\s*[:=]\s*\S|authorization\s*:|(?:github_pat_|gh[pousr]_|sk-|AKIA)[\w-]{14,}|[\w-]{23,30}\.[\w-]{6}\.[\w-]{25,}|(?:cdn\.discordapp\.com|media\.discordapp\.net)\/attachments\/|discord(?:app)?\.com\/api\/webhooks\/|[?&](?:signature|x-amz-signature|sig|token)=/i.test(text);
}

export async function validate(data: Buffer, type: string, outgoing: boolean) {
  checkBatch([data.length]);
  if (type.startsWith("image/")) {
    const { default: sharp } = await import("sharp");
    const image = sharp(data, { limitInputPixels: 25_000_000, failOn: "warning" });
    const info = await image.metadata();
    if ("image/" + info.format !== type || (info.pages ?? 1) > 1 || info.width > 16000 || info.height > 16000)
      throw new Error();
    // Validate a complete decode. Only the model gets a compact, oriented preview.
    const preview = await image.rotate().resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "white" }).jpeg({ quality: 85 }).toBuffer();
    if (outgoing && (info.exif || info.xmp || info.iptc || info.comments?.length || sensitive(data.toString("latin1"))))
      throw new Error();
    if (!outgoing && preview.length > 2 * MiB) throw new Error();
    return outgoing ? { data, type } : { data: preview, type: "image/jpeg" };
  }
  let text = data;
  if (type === "application/pdf") {
    if (outgoing && /\/(?:JavaScript|JS|EmbeddedFile|Launch|OpenAction|RichMedia)\b/.test(data.toString("latin1")))
      throw new Error();
    if (!data.subarray(0, 5).equals(Buffer.from("%PDF-")) || !/%%EOF\s*$/.test(data.subarray(-64).toString("latin1")))
      throw new Error();
    text = await pdfText(data);
  } else if (type !== "text/plain" || data.length > MiB / 2 || data.subarray(0, 5).toString() === "%PDF-") {
    throw new Error();
  }
  const decoded = new TextDecoder("utf8", { fatal: true }).decode(text);
  if (!decoded.trim() || /[\x00-\x08\x0b\x0e-\x1f]/.test(decoded) ||
      (outgoing && (sensitive(decoded) || sensitive(data.toString("latin1"))))) throw new Error();
  return outgoing ? { data, type } : { data: text, type: "text/plain" };
}
