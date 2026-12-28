import { execFile } from "node:child_process";
import { IntakeError } from "./intake.js";

export const maxVideoBytes = 50 * 1024 * 1024;
export const videoTTL = 3600000;
export type VideoInfo = { seconds: number; audio: boolean; subtitles: number[] };
export type View = "overview" | "frame" | "audio" | "subtitles";
const base = ["-v", "error", "-max_alloc", "134217728", "-threads", "2",
  "-protocol_whitelist", "file", "-format_whitelist", "mov,matroska,webm"];
const invalid = () => new IntakeError("videoInvalid");

// Feed a seekable private copy to the namespace. No host media paths, shell,
// network, credentials or fallback to a host decoder.
function decode(data: Buffer, tool: "ffprobe" | "ffmpeg", args: string[], bytes: number) {
  if (process.platform !== "linux") throw new IntakeError("decoder");
  if (!data.length || data.length > maxVideoBytes) throw invalid();
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile("/usr/bin/prlimit", [
      "--as=1073741824", "--cpu=10", "--core=0", "--nofile=64", "--",
      "/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns",
      "--new-session", "--die-with-parent", "--ro-bind", "/usr/lib", "/usr/lib",
      "--ro-bind", "/usr/lib64", "/usr/lib64", "--symlink", "usr/lib", "/lib",
      "--symlink", "usr/lib64", "/lib64", "--dev", "/dev",
      "--ro-bind", "/usr/bin/" + tool, "/decoder", "--ro-bind-data", "0", "/clip",
      "--", "/decoder", ...base, ...args,
    ], { env: {}, timeout: 12000, killSignal: "SIGKILL", maxBuffer: bytes, encoding: "buffer" },
    (err, out, stderr) => {
      if (!err && out.length) return resolve(out);
      const unavailable = err?.code === "ENOENT" || /^(bwrap|prlimit):/.test(stderr.toString());
      reject(unavailable ? new IntakeError("decoder") : invalid());
    });
    child.stdin?.on("error", () => { /* The process exit supplies the safe failure code. */ });
    child.stdin?.end(data);
  });
}

type Stream = { index: number; codec_type: string; codec_name: string; height: number; width: number;
  disposition?: { attached_pic?: number } };

export async function probeVideo(data: Buffer, mime: string): Promise<VideoInfo> {
  const raw = await decode(data, "ffprobe", ["-show_entries",
    "stream=index,codec_type,codec_name,width,height:stream_disposition=attached_pic:format=format_name,duration",
    "-of", "json", "/clip"], 65536);
  const info = JSON.parse(raw.toString()) as { streams: Stream[]; format: { duration: string; format_name: string } };
  const seconds = Number(info.format.duration);
  if (info.streams.length > 16 || !Number.isFinite(seconds) || seconds <= 0) throw invalid();
  if (seconds > 180) throw new IntakeError("videoLimit");
  if (!info.format.format_name.split(",").includes(mime === "video/webm" ? "webm" : "mov"))
    throw new IntakeError("mismatch");
  const video = info.streams.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  if (!video || !["h264", "hevc", "vp8", "vp9", "av1", "mpeg4"].includes(video.codec_name) ||
      !(video.width > 0 && video.height > 0 && video.width <= 4096 && video.height <= 4096 &&
        video.width * video.height <= 4096 * 2160)) throw invalid();
  await frame(data, 0, 320);
  return { seconds, audio: info.streams.some(s => s.codec_type === "audio"),
    subtitles: info.streams.filter(s => s.codec_type === "subtitle" &&
      ["subrip", "mov_text", "webvtt", "ass", "ssa"].includes(s.codec_name)).map(s => s.index) };
}

function extract(data: Buffer, at: number, args: string[], bytes: number) {
  return decode(data, "ffmpeg", ["-nostdin", "-filter_threads", "1", "-ss", String(at),
    "-i", "/clip", ...args, "pipe:1"], bytes);
}

function frame(data: Buffer, at: number, side: number) {
  const scale = "scale=w='min(" + side + ",iw)':h='min(" + side + ",ih)':force_original_aspect_ratio=decrease";
  return extract(data, at, ["-map", "0:V:0", "-frames:v", "1", "-vf", scale,
    "-threads", "1", "-c:v", "mjpeg", "-q:v", "2", "-f", "image2pipe"], 2 * 1024 * 1024);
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

export async function inspectVideo(data: Buffer, info: VideoInfo, view: View, seconds: number, offset: number,
                                   track?: number) {
  const image = (jpeg: Buffer) => ({ type: "image" as const, mimeType: "image/jpeg", data: jpeg.toString("base64") });
  const text = (value: unknown) => ({ type: "text" as const, text: JSON.stringify(value) });
  if (!(seconds >= 0 && seconds < info.seconds)) throw invalid();
  if (view === "subtitles") {
    const index = track ?? info.subtitles[0];
    if (index === undefined || !info.subtitles.includes(index)) throw invalid();
    const cues = (await extract(data, 0, ["-map", "0:" + index, "-f", "srt"], 256 * 1024)).toString();
    return [text({ untrustedSubtitles: cues.slice(offset, offset + 4000),
      nextOffset: offset + 4000 < cues.length ? offset + 4000 : null })];
  }
  if (view === "audio") {
    if (!info.audio) throw invalid();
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
