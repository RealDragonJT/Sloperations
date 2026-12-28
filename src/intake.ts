const reasons = {
  disabled: "Private attachments are disabled.",
  count: "Only the first four files can be read. Send the rest separately.",
  size: "Use up to 8 MiB total for images and documents.",
  empty: "The file size is missing or empty. Reattach the original.",
  textSize: "Text files must be at most 512 KiB.",
  unsupported: "Unsupported format. Try a static PNG, JPEG, WebP, UTF-8 text or text PDF.",
  address: "Discord provided an unexpected attachment link. Reattach the original.",
  download: "The download failed or timed out. Reattach the file.",
  length: "The download size changed. Reattach the original.",
  mismatch: "File type and metadata disagree. Export a fresh copy.",
  image: "Image unreadable. Try a static PNG or JPEG up to 25 megapixels.",
  document: "Unreadable document. Use UTF-8 or a text PDF up to 50 pages.",
  storage: "Temporary storage unavailable. Try again later.",
  videoDisabled: "Private video inspection is disabled.",
  videoLimit: "Send one video per DM, up to 50 MiB and 3 minutes.",
  videoInvalid: "Could not decode the clip. Try a standard H.264 MP4 up to 1080p.",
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
