import { Bridge } from "./bridge.js";
import { Inbox, Machine, owner, reply } from "./simulation.js";

const inbox = new Inbox();
const machine = new Machine(120_000);
const bridge = new Bridge(":memory:", owner, inbox,
  new Map([["workstation", { t3: machine.t3, shareQuestions: true }]]));
const sync = () => bridge.sync("workstation");

console.log("Offline demo · No network requests or credentials\n");
try {
  await sync();
  machine.ask();
  await sync();
  console.log("Discord DM\n" + inbox.messages.get("1")!.content);
  const choice = process.argv[2] ?? "2";
  console.log("\nOwner replies →", choice);
  const outcome = await bridge.reply(reply("1", choice));
  if (outcome !== "accepted") throw new Error("Choose 1 for CSV or 2 for JSON.");
  console.log("T3 receives", machine.answers[0]);
  console.log(inbox.messages.get("1")!.content);

  console.log("\nSecond question · answered directly in T3");
  const next = { threadId: "thread-1", requestId: "request-2", kind: "user_input" } as const;
  machine.ask(next);
  await sync();
  machine.resolve(next);
  await sync();
  console.log("Question DM removed →", !inbox.messages.has("2"));
  console.log("Late Discord reply →", await bridge.reply(reply("2", "1")));
} finally {
  await bridge.close();
}
