const reasons = {
  disabled: "Private attachments are disabled.",
  disk: "Not enough private disk space. Free space or retry after temporary files expire.",
  memory: "Insufficient decoder memory. Retry when the host is less busy or export a smaller copy.",
  timeout: "The download stalled or the preview exceeded its time budget. Retry.",
  transport: "The file cannot fit Discord's message upload request. Split or compress it before staging.",
  address: "Discord provided an unexpected attachment link. Reattach the original.",
  download: "The download failed or timed out. Reattach the file.",
  length: "The download was incomplete or its length disagreed with the server. Reattach the original.",
  image: "No image preview. The original is intact. Use open_attachment.",
  document: "No text preview. The original is intact. Use open_attachment.",
  localOnly: "Native video needs a confirmed MP4 or WebM clip that is not labeled as audio. Use inspect_video or open_attachment locally.",
  expired: "Attachment unavailable or expired. Reattach the original.",
  size: "Server chat files are limited to 100 MiB each and 1 GiB a day. Send a smaller copy.",
  scope: "Not available during a server chat turn. In an owner DM, try again in a few seconds.",
  original: "This is an original someone sent. It can't be posted to a server.",
  storage: "Temporary storage unavailable. Try again later.",
  selection: "Choose a time within the clip and an available track. For standalone audio use the audio view.",
  videoInvalid: "No media preview. The original is intact. Use open_attachment.",
  decoder: "The isolated video decoder is unavailable. Try again later.",
} as const;

export class IntakeError extends Error {
  constructor(readonly reason: keyof typeof reasons, readonly status?: number) {
    super(reasons[reason]);
  }
}

export function issue(index: number, error: unknown) {
  const safe = error instanceof IntakeError ? error : new IntakeError("storage");
  const status = safe.status && Number.isInteger(safe.status) && safe.status >= 400 && safe.status <= 599
    ? safe.status : undefined;
  return { index, reason: safe.reason, status, message: safe.message };
}
export type Issue = ReturnType<typeof issue>;
export type Received = { index: number; token: string; type: string; ext?: string; bytes: number };
export type Intake = { prompt: string; note?: string; files?: Received[]; issues: Issue[] };
