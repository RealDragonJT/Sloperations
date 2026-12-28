const reasons = {
  disabled: "Private attachments are disabled.",
  disk: "Not enough private disk space. Free space or retry after temporary files expire.",
  memory: "Insufficient decoder memory. Retry when the host is less busy or export a smaller copy.",
  timeout: "Processing stalled or exceeded the decoder's resource budget. Retry or re-encode the file.",
  transport: "The file cannot fit Discord's message upload request. Split or compress it before staging.",
  empty: "The file size is missing or empty. Reattach the original.",
  unsupported: "Unsupported format. Try a static PNG, JPEG, WebP, UTF-8 text or text PDF, or a supported media file.",
  address: "Discord provided an unexpected attachment link. Reattach the original.",
  download: "The download failed or timed out. Reattach the file.",
  length: "The download was incomplete or its length disagreed with the source. Reattach the original.",
  mismatch: "File type and metadata disagree. Export a fresh copy.",
  image: "Image unreadable. Try a static PNG or JPEG or WebP.",
  document: "Unreadable document. Use UTF-8 or a PDF with extractable text.",
  storage: "Temporary storage unavailable. Try again later.",
  videoDisabled: "Private media inspection is disabled.",
  selection: "Choose a time within the clip and an available track. For standalone audio use the audio view.",
  videoInvalid: "Could not decode this media. Export as H.264 MP4 or a standard audio file.",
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
export type Intake = { prompt: string; issues: Issue[] };
