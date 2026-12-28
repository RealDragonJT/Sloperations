import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync } from "node:fs";
import { openStore, settings } from "./continuity.js";
import { Attachments } from "./attachments.js";
import { companion } from "./companion.js";

process.umask(0o077);
const [, , file, project] = process.argv;
if (!file || !project || !existsSync(file)) throw new Error("Initialize coordinator tools in the bridge first");
const db = openStore(file, project);
const config = settings(db);
const server = companion(db, config.attachments ? new Attachments(db, file, config.video) : undefined);
server.server.onclose = () => db.close();
await server.connect(new StdioServerTransport());
