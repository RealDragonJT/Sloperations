import type { Upload } from "./media.js";
import { safe } from "./routing.js";

export type Part = { components: object[] } | { files: Upload[] };
export const display = (content: string) => ({ type: 10, content });
const fence = "```";

export function split(text: string) {
  const parts: string[] = [];
  let opening = "";
  while (text) {
    const prefix = opening ? opening + "\n" : "";
    if (prefix.length + text.length <= 4000) {
      parts.push(prefix + text);
      break;
    }
    const max = 3996 - prefix.length;
    let end = max;
    for (const sep of ["\n\n", "\n", " "]) {
      const index = text.lastIndexOf(sep, max - sep.length);
      if (index >= max / 2) { end = index + sep.length; break; }
    }
    if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    const chunk = text.slice(0, end);
    for (const line of chunk.split("\n")) {
      if (line.trimStart().startsWith(fence)) opening = opening ? "" : line.slice(0, 100);
    }
    parts.push(prefix + chunk + (opening ? "\n" + fence : ""));
    text = text.slice(end);
  }
  return parts;
}

export function progress(updates: string[], start: number, end?: number): Part {
  const body = updates.join("\n\n");
  const excerpt = (s: string, limit: number) => s.length <= limit ? s :
    "…\n" + s.slice(2 - limit).replace(/^[\uDC00-\uDFFF]/, "");
  if (!end) return { components: [display("**Working** · <t:" + Math.floor(start / 1000) + ":R>\n" +
    excerpt(updates.at(-1) ?? "", 3900))] };
  const seconds = Math.max(1, Math.round((end - start) / 1000));
  const elapsed = seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
  return { components: [{ type: 24, items: [{ label: "Continued for " + elapsed, expanded: false,
    components: [display(excerpt(body, 3950))] }] }] };
}

const cells = (s: string) => s.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map(c => c.trim());

function table(source: string[], index: number): Part {
  const rows = source.filter((_, i) => i !== 1).map(cells);
  const header = rows[0]!;
  const widths = header.map((_, i) => Math.max(...rows.map(row => row[i]?.length ?? 0)));
  if (rows.length <= 9 && widths.reduce((a, b) => a + b + 2, 0) <= 37 &&
      rows.every(r => r.length === widths.length) && !source.join("").includes(fence)) {
    const text = rows.map(r => r.map((v, i) => v.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
    return { components: [display(fence + "\n" + text + "\n" + fence)] };
  }
  return { files: [{ name: "table-" + index + ".md", contentType: "text/markdown",
    data: Buffer.from(source.join("\n")) }] };
}

export function formatReply(raw: string) {
  const text = safe(raw);
  const lines = text.split("\n"), result: Part[] = [];
  let start = 0, inside = false, count = 0;
  function prose(end: number) {
    const value = lines.slice(start, end).join("\n");
    if (value.trim()) for (const chunk of split(value)) result.push({ components: [display(chunk)] });
  }
  for (let i = 0; i < lines.length - 2; i++) {
    if (lines[i]!.trimStart().startsWith(fence)) inside = !inside;
    if (inside || !lines[i]!.includes("|") || !lines[i + 1]!.includes("|") ||
        !cells(lines[i + 1]!).every(s => /^:?-{3,}:?$/.test(s)) || !lines[i + 2]!.includes("|")) continue;
    prose(i);
    start = i + 2;
    while (start < lines.length && lines[start]!.includes("|")) start++;
    result.push(table(lines.slice(i, start), ++count));
    i = start - 1;
  }
  prose(lines.length);
  return result;
}
