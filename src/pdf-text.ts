// One page at a time in a separate, memory-limited process. No parser diagnostics leave it.
import { getDocumentProxy } from "unpdf";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureSpace } from "./resources.js";
import { IntakeError } from "./intake.js";

console.log = console.warn = console.info = () => {};
try {
  const [, , source, dest] = process.argv;
  const pdf = await getDocumentProxy(new Uint8Array(readFileSync(source!)), {
    useSystemFonts: false, useWorkerFetch: false, verbosity: 0,
  });
  const fd = openSync(dest!, "wx", 0o600);
  try {
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const text = content.items.map(item => "str" in item ? item.str : "").join(" ") + "\n";
      ensureSpace(dirname(dest!), Buffer.byteLength(text));
      writeFileSync(fd, text);
      page.cleanup();
    }
  } finally { closeSync(fd); }
} catch (e) {
  process.exitCode = e instanceof IntakeError || (e as NodeJS.ErrnoException).code === "ENOSPC" ? 2 : 1;
}
