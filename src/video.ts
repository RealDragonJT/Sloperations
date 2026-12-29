import { spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { IntakeError } from "./intake.js";
import { ensureSpace } from "./resources.js";
import type { VoiceNote } from "./voice.js";

type Source = string | Buffer;
export type VideoInfo = { seconds: number; audio: boolean; audioOnly?: boolean; subtitles: number[] };
export type Probe = { type: string; video: VideoInfo };
export type View = "overview" | "frame" | "audio" | "subtitles";
const base = ["-v", "error", "-max_alloc", "134217728", "-threads", "2",
  "-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm,mp3,flac,wav,ogg"];
const invalid = () => new IntakeError("videoInvalid");

// Feed a seekable private copy to the namespace. No host media paths, shell,
// network, credentials or fallback to a host decoder. An output descriptor
// streams a size-limited file and allows a full pass over a long recording.
function decode(data: Source, tool: "ffprobe" | "ffmpeg", args: string[], bytes: number, page?: number, output?: number) {
  if (process.platform !== "linux") throw new IntakeError("decoder");
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn("/usr/bin/prlimit", [
      "--as=1073741824", "--cpu=" + (output === undefined ? 10 : 120), "--core=0",
      ...(output === undefined ? [] : ["--fsize=" + bytes]), "--nofile=64", "--",
      "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns",
      "--new-session", "--die-with-parent", "--ro-bind", "/usr/lib", "/usr/lib",
      "--ro-bind", "/usr/lib64", "/usr/lib64", "--symlink", "usr/lib", "/lib",
      "--symlink", "usr/lib64", "/lib64", "--dev", "/dev",
      "--ro-bind", "/usr/bin/" + tool, "/decoder",
      ...(typeof data === "string" ? ["--ro-bind", data, "/clip"] : ["--ro-bind-data", "0", "/clip"]),
      "--", "/decoder", ...base, ...args,
    ], { env: {}, timeout: output === undefined ? 12000 : 120000, killSignal: "SIGKILL",
      stdio: ["pipe", output ?? "pipe", "pipe"] });
    const parts: Buffer[] = [];
    let count = 0, diagnostic = "", overflow = false;
    child.stderr!.on("data", chunk => { if (diagnostic.length < 256) diagnostic += chunk.toString().slice(0, 256); });
    child.stdout?.on("data", (chunk: Buffer) => {
      const start = count;
      count += chunk.length;
      if (page !== undefined) {
        // Retain only the requested UTF-8 window plus lookahead, never the whole subtitle stream.
        if (count > page && start < page + bytes)
          parts.push(chunk.subarray(Math.max(0, page - start), page + bytes - start));
      } else if (count > bytes) { overflow = true; child.kill("SIGKILL"); }
      else parts.push(chunk);
    });
    child.on("error", () => reject(new IntakeError("decoder")));
    child.on("close", (code, signal) => {
      if (overflow || /Cannot allocate memory/i.test(diagnostic)) return reject(new IntakeError("memory"));
      if (signal || code === 137 || code === 152) return reject(new IntakeError("timeout"));
      if (code === 0 && (count || output !== undefined)) return resolve(Buffer.concat(parts));
      reject(/^(bwrap|prlimit):/.test(diagnostic) ? new IntakeError("decoder") : invalid());
    });
    child.stdin!.on("error", () => {});
    child.stdin!.end(typeof data === "string" ? undefined : data);
  });
}

type Stream = { index: number; codec_type: string; codec_name: string; height: number; width: number;
  disposition?: { attached_pic?: number } };

// Detect the container and streams from content. Demuxer families are shared and
// attached album art is not a movie, so names and MIME labels never decide.
export async function probeVideo(data: Source): Promise<Probe> {
  const raw = await decode(data, "ffprobe", ["-show_entries",
    "stream=index,codec_type,codec_name,width,height:stream_disposition=attached_pic:" +
      "format=format_name,duration:format_tags=major_brand",
    "-of", "json", "/clip"], Math.floor(process.availableMemory() / 16));
  const info = JSON.parse(raw.toString()) as { streams?: Stream[];
    format?: { duration?: string; format_name?: string; tags?: { major_brand?: string } } };
  const seconds = Number(info.format?.duration);
  const formats = info.format?.format_name?.split(",") ?? [];
  const streams = info.streams ?? [];
  if (!Number.isFinite(seconds) || seconds <= 0) throw invalid();
  const video = streams.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  const audio = streams.some(s => s.codec_type === "audio");
  if (!video) {
    if (!audio) throw invalid();
    return { type: formats.includes("mov") ? "audio/mp4" : "audio/*", video: { seconds, audio: true, audioOnly: true, subtitles: [] } };
  }
  if (!["h264", "hevc", "vp8", "vp9", "av1", "mpeg4"].includes(video.codec_name) ||
      !(video.width > 0 && video.height > 0 && Number.isSafeInteger(video.width * video.height))) throw invalid();
  const brand = info.format?.tags?.major_brand?.trim();
  const type = formats.includes("webm") ? "video/webm"
    : formats.includes("mov") && brand && brand !== "qt" ? "video/mp4" : "video/quicktime";
  return { type, video: { seconds, audio,
    subtitles: streams.filter(s => s.codec_type === "subtitle" &&
      ["subrip", "mov_text", "webvtt", "ass", "ssa"].includes(s.codec_name)).map(s => s.index) } };
}

function extract(data: Source, at: number, args: string[], bytes: number, page?: number) {
  return decode(data, "ffmpeg", ["-nostdin", "-filter_threads", "1", "-ss", String(at),
    "-i", "/clip", ...args, "pipe:1"], bytes, page);
}

// Excerpts are mono, so encode mono with a fast preset. Constant bitrate keeps seeks accurate without a header that needs rewriting.
export async function toMp3(data: Source, seconds: number, dest: string, sharing = false) {
  const limit = Math.ceil(seconds * (sharing ? 26000 : 13000)) + 1048576;
  ensureSpace(dirname(dest), limit);
  const fd = openSync(dest, "wx", 0o600);
  try {
    await decode(data, "ffmpeg", ["-nostdin", "-i", "/clip", "-map", "0:a:0", "-map_metadata", "-1", "-map_chapters", "-1",
      "-c:a", "libmp3lame", "-b:a", sharing ? "192k" : "96k", "-compression_level", "7", "-ac", sharing ? "2" : "1", "-ar", "44100", "-write_xing", "0", "-id3v2_version", "0",
      "-f", "mp3", "pipe:1"], limit, undefined, fd);
    if (!fstatSync(fd).size) throw invalid();
  } catch (e) {
    rmSync(dest, { force: true });
    throw e;
  } finally { closeSync(fd); }
}

// What Discord clients upload: mono 48 kHz Opus in Ogg, with up to 256 loudness points.
export async function toVoiceNote(audio: Buffer): Promise<VoiceNote> {
  const convert = (bytes: number, ...args: string[]) => decode(audio, "ffmpeg", ["-nostdin", "-i", "/clip", "-map", "0:a:0",
    "-map_metadata", "-1", "-ac", "1", ...args, "pipe:1"], bytes);
  const rate = 8000, longest = 180;
  const pcm = await convert(rate * 2 * longest, "-ar", String(rate), "-f", "s16le");
  const data = await convert(2 * 1024 * 1024, "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", "-f", "ogg");
  const samples = Math.floor(pcm.length / 2), seconds = samples / rate;
  if (seconds < 0.2 || data.toString("latin1", 0, 4) !== "OggS") throw invalid();
  return { data, seconds: Math.round(seconds * 100) / 100, waveform: waveform(pcm, Math.min(256, Math.ceil(seconds * 10))) };
}

export function waveform(pcm: Buffer, points: number) {
  const samples = Math.floor(pcm.length / 2);
  const levels = Array.from({ length: points }, (_, i) => {
    const from = Math.floor(i * samples / points), to = Math.max(from + 1, Math.floor((i + 1) * samples / points));
    let sum = 0;
    for (let s = from; s < to && s < samples; s++) sum += pcm.readInt16LE(s * 2) ** 2;
    return Math.sqrt(sum / (to - from));
  });
  const peak = Math.max(...levels, 1);
  return Buffer.from(levels.map(level => Math.round(level / peak * 255))).toString("base64");
}

function frame(data: Source, at: number, side: number) {
  const scale = "scale=w='min(" + side + ",iw)':h='min(" + side + ",ih)':force_original_aspect_ratio=decrease";
  return extract(data, at, ["-map", "0:V:0", "-frames:v", "1", "-vf", scale,
    "-threads", "1", "-c:v", "mjpeg", "-q:v", "2", "-f", "image2pipe"], side * side * 4);
}

// Mono signed 16-bit PCM. Set real sizes because stdout is not seekable.
function wave(samples: Buffer) {
  const h = Buffer.alloc(44);
  h.write("RIFF"); h.writeUInt32LE(36 + samples.length, 4); h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34); h.write("data", 36); h.writeUInt32LE(samples.length, 40);
  return Buffer.concat([h, samples]);
}

// Byte offsets remain valid across pages even when a UTF-8 character spans the boundary.
export function utf8Page(data: Buffer, offset: number) {
  let end = Math.min(4000, data.length);
  while (end > 0 && end < data.length && (data[end]! & 0xc0) === 0x80) end--;
  if (!end && data.length) throw new Error();
  return { value: data.toString("utf8", 0, end), nextOffset: end < data.length ? offset + end : null };
}

export async function inspectVideo(data: Source, info: VideoInfo, view: View, seconds: number, offset: number,
                                   track?: number) {
  const image = (jpeg: Buffer) => ({ type: "image" as const, mimeType: "image/jpeg", data: jpeg.toString("base64") });
  const text = (value: unknown) => ({ type: "text" as const, text: JSON.stringify(value) });
  // Audio has no contact sheet. Its duration is the useful overview.
  if (info.audioOnly && view === "overview") return [text(info)];
  if (!(seconds >= 0 && seconds < info.seconds) || (info.audioOnly && view !== "audio"))
    throw new IntakeError("selection");
  if (view === "subtitles") {
    const index = track ?? info.subtitles[0];
    if (index === undefined || !info.subtitles.includes(index)) throw new IntakeError("selection");
    const cues = await extract(data, 0, ["-map", "0:" + index, "-f", "srt"], 4001, offset);
    const page = utf8Page(cues, offset);
    return [text({ untrustedSubtitles: page.value, nextOffset: page.nextOffset })];
  }
  if (view === "audio") {
    if (!info.audio) throw new IntakeError("selection");
    const pcm = await extract(data, seconds, ["-map", "0:a:0", "-t", "12", "-ac", "1", "-ar", "16000",
      "-f", "s16le"], 400000);
    return [{ type: "audio" as const, mimeType: "audio/wav", data: wave(pcm).toString("base64") }];
  }
  if (view === "frame") return [image(await frame(data, seconds, 1600))];
  const { default: sharp } = await import("sharp");
  const tiles = [];
  const times = [];
  const start = Date.now();
  for (let i = 0; i < 6; i++) {
    const at = Math.floor(info.seconds * (i + 0.5) / 6 * 1000) / 1000;
    // Sparse footage can end before the last requested seek. Leave a
    // missing slot rather than substituting a frame at a different time.
    if (Date.now() - start > 24000) { times.push(null); continue; }
    try {
      const input = await sharp(await frame(data, at, 640), { limitInputPixels: 640 * 640 })
        .resize(640, 400, { fit: "contain" }).jpeg().toBuffer();
      times.push(at);
      tiles.push({ input, top: Math.floor(i / 2) * 400, left: i % 2 * 640 });
    } catch { times.push(null); }
  }
  if (!tiles.length) throw invalid();
  const sheet = await sharp({ create: { width: 1280, height: 1200, channels: 3, background: "black" } })
    .composite(tiles).jpeg({ quality: 88 }).toBuffer();
  return [image(sheet), text({ approximateSecondsInReadingOrder: times, ...info })];
}
