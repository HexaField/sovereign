// Scratch: A publishes a private neighbourhood on the staging executor (default perspectiveDiffSync
// link language), sets the call policy to gateway, B joins; writes the run-spike world file.
// The final `cleanup` mode removes both perspectives so nothing is left running.
//   tsx scratch/staging-neighbourhood.ts <ad4m-core> <executor-url> <accounts.json> <world-out>
//   tsx scratch/staging-neighbourhood.ts <ad4m-core> <executor-url> <accounts.json> <world-out> cleanup
import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const [core, url, accountsFile, worldOut, mode] = process.argv.slice(2);
const { Ad4mClient, Perspective } = await import(pathToFileURL(`${core}/lib/index.js`).href);
const accounts = JSON.parse(readFileSync(accountsFile, "utf8")) as { users: Record<string, { token: string; did: string }> };
const A = new Ad4mClient(url, accounts.users["Hex call A"].token);
const B = new Ad4mClient(url, accounts.users["Hex call B"].token);
const PDS = "QmzSYwdgDHiHEiqgzm5fqcAFE6WWyYT1wXvqB1W7fSBGGXkGJ5d";

if (mode === "cleanup") {
  const w = JSON.parse(readFileSync(worldOut, "utf8"));
  for (const [name, c] of [["A", A], ["B", B]] as const) {
    for (const p of (await c.perspective.all()).filter((p: any) => p.sharedUrl === w.url)) {
      try { await c.perspective.remove(p.uuid); console.log("removed perspective for", name); } catch (e) { console.log("remove failed", name, String(e).slice(0, 200)); }
    }
  }
  process.exit(0);
}

const perspective = await A.perspective.add("Hex call test");
const language = await A.languages.applyTemplateAndPublish(PDS, JSON.stringify({ uid: randomUUID(), name: "hex call test", description: "call presence spike" }));
console.log("language published", language.address);
const nhUrl = await A.neighbourhood.publishFromPerspective(perspective.uuid, language.address, new Perspective([]));
console.log("neighbourhood", nhUrl);
const proxy = (await A.perspective.byUUID(perspective.uuid)).getNeighbourhoodProxy();
await proxy.setSfuConfig(nhUrl, { mode: "gateway", fallback: "mesh", maxMeshParticipants: 6 });
const joined = await B.neighbourhood.joinFromUrl(nhUrl);
console.log("B joined", joined.uuid);
console.log("sfuConfig as B", JSON.stringify(await (await B.perspective.byUUID(joined.uuid)).getNeighbourhoodProxy().sfuConfig(nhUrl)));
writeFileSync(worldOut, JSON.stringify({ url: nhUrl, executor: url, users: Object.fromEntries(Object.entries(accounts.users).map(([k, v]) => [k, { ...v }])) }), { mode: 0o600 });
process.exit(0);
