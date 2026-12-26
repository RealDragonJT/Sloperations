import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { REST } from "discord.js";
import { provision, SetupError, type API, type Layout } from "./provision.js";

function setting(name: string) {
  const value = process.env[name];
  if (!value) throw new SetupError("Missing " + name);
  return value;
}

async function main() {
  process.umask(0o077);
  const state = setting("STATE_DIRECTORY");
  const layout = JSON.parse(readFileSync(join(state, "layout.json"), "utf8")) as Layout;
  const target = {
    guildId: setting("DISCORD_GUILD_ID"), ownerId: setting("DISCORD_OWNER_ID"), botId: setting("DISCORD_BOT_ID"),
  };
  const token = readFileSync(setting("DISCORD_TOKEN_FILE"), "utf8").trim();
  const rest = new REST({ retries: 0, timeout: 15_000 }).setToken(token);
  const reason = "Sloperations private server setup";
  const api: API = {
    get: route => rest.get(route),
    post: (route, body) => rest.post(route, { body, reason }),
    patch: (route, body) => rest.patch(route, { body, reason }),
  };
  const args = process.argv.slice(2);
  const result = await provision(api, target, layout, args);
  if (args.length === 0) {
    console.log("Preview only. Pending changes:", result.changes.length);
    for (const change of result.changes) console.log(change);
    return;
  }
  // Read every route back before replacing the previous manifest. Never persist webhook tokens.
  const verified = await provision(api, target, layout, []);
  if (verified.changes.length) throw new SetupError("Incomplete setup. Preview again before retrying.");
  const output = join(state, "routes.json");
  const tmp = output + "." + process.pid;
  writeFileSync(tmp, JSON.stringify(verified.manifest, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(tmp, output);
  console.log("Verified routes:", Object.keys(verified.manifest.routes).length, "Changes:", result.changes.length);
}

main().catch(error => {
  // REST errors can include sensitive response bodies and request details.
  if (error instanceof SetupError) console.error(error.message);
  else console.error("Setup failed. Check credentials, permissions and layout. Discord status:",
    typeof error?.status === "number" ? error.status : "unavailable",
    "code:", typeof error?.code === "number" ? error.code : "unavailable");
  process.exitCode = 1;
});
