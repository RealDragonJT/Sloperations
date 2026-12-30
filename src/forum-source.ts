import { DatabaseSync } from "node:sqlite";
import { lstatSync, readFileSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cli, localMcp } from "./host.js";
import { download, MiB, type Attachment, type Upload } from "./media.js";
import { link, type Row } from "./routing.js";
import { ResponseDenied, T3, type Sent } from "./t3.js";

export type Item = {
  position: number; itemId: string; messageId: string; runId: string; type: string; status?: string;
  createdBy: string; creationSource: string; text: string; textTruncated?: boolean; nextTextOffset?: number;
  senderThreadId?: string; sourceThreadId?: string; visibility?: string; updatedAt: string;
};
export type Run = { runId: string; status: string; startedAt?: string; requestedAt: string; completedAt?: string };
export type Page = {
  thread: { threadId: string; projectId: string; link?: string; archived?: boolean; movedTo?: object;
    parentThreadId?: string; delegatedFrom?: object; readOnly?: boolean; pendingRequestCount?: number };
  recentRuns: Run[]; items: Item[]; hasMore: boolean;
};
export type FileRef = { id: string; type: "image" | "file"; name: string; mimeType: string; sizeBytes: number };
export type Conversation = {
  read(after?: number): Promise<Page>;
  send(id: string, message: string, files: FileRef[]): Promise<Sent>;
  upload(file: Attachment, post: string): Promise<FileRef>;
  files(item: Item): Upload[];
};

// MCP's message view omits attachments. Resolve only metadata bound to the exact
// source message, never links, Markdown paths, or arbitrary files in a workspace.
export function sentFiles(userdata: string, environment: string, thread: string, item: Item): Upload[] {
  if (readFileSync(join(userdata, "environment-id"), "utf8").trim() !== environment) throw new Error("Wrong store");
  const db = new DatabaseSync(join(userdata, "statev2.sqlite"), { readOnly: true });
  try {
    const row = db.prepare(`SELECT json_extract(payload_json,'$.attachments') files
      FROM orchestration_v2_projection_messages WHERE thread_id=? AND message_id=? AND run_id=? AND streaming=0`)
      .get(thread, item.messageId, item.runId);
    if (!row?.files) return [];
    const dir = join(userdata, "attachments");
    const files = JSON.parse(String(row.files)) as FileRef[];
    if (!files.length) return [];
    const entries = readdirSync(dir);
    return files.map(f => {
      if (!/^[\w-]+$/.test(f.id) || /[\/\\\x00-\x1f]/.test(f.name)) throw new Error("Invalid file");
      const matches = entries.filter(n => n.startsWith(f.id + ".") && /^\.\w+$/.test(n.slice(f.id.length)));
      if (matches.length !== 1) throw new Error("File unavailable");
      const path = join(dir, matches[0]!);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size !== f.sizeBytes || stat.size > 10 * MiB) throw new Error("Invalid file");
      return { name: f.name, data: readFileSync(path), contentType: f.mimeType };
    });
  } finally { db.close(); }
}

export function conversation(port: number, token: string, environment: string, local: boolean,
                             row: Row, userdata?: string): Conversation {
  const thread = row.thread;
  const remote = local ? undefined : environment;
  const call = localMcp(port, cli, fetch, undefined, undefined, undefined, { thread, environment: remote, token });
  const tool = (name: string, args: object) => call("tools/call", { name, arguments: {
    ...args, ...(remote ? { environmentId: remote } : {}),
  } });
  async function page(args: object) {
    const result = await tool("t3_thread_read", { view: "messages", threadId: thread, ...args }) as Page;
    const t = result?.thread;
    const native = "t3-thread://v2/" + environment + "/" + thread;
    const web = link(environment, thread);
    if (t?.threadId !== thread || t.projectId !== row.project || t.movedTo || t.parentThreadId ||
        t.delegatedFrom || t.readOnly || !Array.isArray(result.items) || !Array.isArray(result.recentRuns) ||
        ![native, web].some(url => t.link === url || t.link?.endsWith("](" + url + ")"))) throw new Error("Source changed");
    return result;
  }
  return {
    async read(after) {
      const result = await page(after === undefined ? { limit: 1, maxCharsPerItem: 1, runLimit: 1 } :
        { afterPosition: after, limit: 50, maxCharsPerItem: 20000, runLimit: 50 });
      if (after !== undefined) for (const item of result.items) {
        let offset = item.nextTextOffset;
        while (offset !== undefined) {
          const more = (await page({ itemId: item.itemId, textOffset: offset, maxCharsPerItem: 20000 })).items[0];
          if (!more || more.itemId !== item.itemId || more.updatedAt !== item.updatedAt ||
              (more.nextTextOffset !== undefined && more.nextTextOffset <= offset)) throw new Error("Item changed");
          item.text += more.text;
          offset = more.nextTextOffset;
        }
      }
      return result;
    },
    async upload(file, post) {
      if (remote) throw new ResponseDenied("File delivery needs a local endpoint");
      const dir = mkdtempSync(join(tmpdir(), "forum-"));
      try {
        const path = join(dir, "upload");
        await download(file, post, path, fetch, { most: 50 * MiB });
        const data = readFileSync(path);
        const mimeType = file.content_type?.split(";")[0] || "application/octet-stream";
        const type = /^image\/(png|jpeg|webp|gif)$/.test(mimeType) ? "image" : "file";
        const upload = { name: file.filename, type, sizeBytes: data.length, mimeType } as const;
        const result = await tool("t3_attachment_prepare_upload", { upload }) as { relativeUrl: string; attachmentId: string };
        if (!/^\/api\/attachments\/upload\/[\w.-]+$/.test(result.relativeUrl)) throw new Error("Unexpected upload URL");
        const response = await fetch("http://127.0.0.1:" + port + result.relativeUrl, {
          method: "POST", body: new Uint8Array(data), headers: { "content-type": mimeType }, redirect: "error",
          signal: AbortSignal.timeout(60000),
        });
        if (!response.ok) throw new Error("Upload failed");
        return { ...upload, id: result.attachmentId };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
    async send(id, message, files) {
      if (!files.length) return new T3(call, remote).queueDM(thread, id, message);
      const receipt = await tool("t3_thread_send_attachments", { threadId: thread, message,
        attachments: files, clientRequestId: id }) as Sent & { threadId: string };
      if (receipt?.threadId !== thread || !receipt.runId || !receipt.messageId) throw new Error("Invalid file receipt");
      return receipt;
    },
    files: item => userdata ? sentFiles(userdata, environment, thread, item) : [],
  };
}
