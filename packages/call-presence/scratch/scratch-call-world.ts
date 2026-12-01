// Scratch: starts an SFU e2e world and writes its connection info; stops on SIGTERM/SIGINT.
import { writeFileSync, mkdirSync } from "node:fs";
import { startWorld } from "./helpers/sfu/e2e/world.js";
const out = process.argv[2] ?? "/tmp/call-presence-spike/world.json";
const n = Number(process.argv[3] ?? 3);
const names = ["hexa", "hexb", "hexc"].slice(0, n);
mkdirSync("/tmp/call-presence-spike", { recursive: true });
const world = await startWorld({
  id: "callpresence",
  users: names.map((name) => ({ name })),
  neighbourhoods: [{ name: "room", owner: names[0], members: names, call: { mode: "gateway" } }],
});
writeFileSync(out, JSON.stringify({
  url: world.url("room"),
  users: Object.fromEntries(names.map((k) => [k, { port: world.users[k].port, token: world.users[k].token, did: world.users[k].did }])),
}, null, 1));
console.log("WORLD READY", out);
const stop = async () => { await world.stop(); process.exit(0); };
process.on("SIGTERM", stop); process.on("SIGINT", stop);
setInterval(() => {}, 1 << 30);
