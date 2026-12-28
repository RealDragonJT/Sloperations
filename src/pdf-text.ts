// Run in a short-lived, memory-limited process. Never send parser diagnostics to MCP.
import { getDocumentProxy, extractText } from "unpdf";

console.log = console.warn = console.info = () => {};
try {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const pdf = await getDocumentProxy(new Uint8Array(Buffer.concat(chunks)), {
    useSystemFonts: false, useWorkerFetch: false, verbosity: 0,
  });
  if (pdf.numPages > 50) throw new Error();
  const { text } = await extractText(pdf, { mergePages: true });
  if (!text.trim() || Buffer.byteLength(text) > 512 * 1024) throw new Error();
  process.stdout.write(text);
} catch { process.exitCode = 1; }
