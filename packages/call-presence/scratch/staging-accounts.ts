// Scratch: creates (first run) and logs in (every run) the two staging call accounts, writes the
// run-spike world file. Credentials live in the secrets file only; nothing secret is printed.
//   tsx scratch/staging-accounts.ts <ad4m-core> <executor-url> <world-out>
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

const [core, url, worldOut] = process.argv.slice(2);
const SECRETS = `${process.env.HOME}/.sovereign/data/secrets/staging-call-accounts.json`;
const { Ad4mClient } = await import(pathToFileURL(`${core}/lib/index.js`).href);

type Account = { email: string; password: string; did?: string };
let accounts: Record<string, Account>;
if (existsSync(SECRETS)) accounts = JSON.parse(readFileSync(SECRETS, "utf8"));
else {
  mkdirSync(dirname(SECRETS), { recursive: true });
  const mk = (tag: string): Account => ({ email: `joshfield999+hexcall${tag}@gmail.com`, password: randomBytes(24).toString("base64url") });
  accounts = { "Hex call A": mk("a"), "Hex call B": mk("b") };
  writeFileSync(SECRETS, JSON.stringify(accounts, null, 1), { mode: 0o600 });
  chmodSync(SECRETS, 0o600);
}

const world: Record<string, { token: string; did: string }> = {};
for (const [name, acc] of Object.entries(accounts)) {
  const anon = new Ad4mClient(url);
  const verification = await anon.agent.requestLoginVerification(acc.email);
  console.log(name, "requestLoginVerification:", JSON.stringify({ ...verification, token: undefined }));
  if (!acc.did) {
    const created = await anon.agent.createUser(acc.email, acc.password);
    console.log(name, "createUser:", created.success, created.error ?? "");
    if (!created.success) throw new Error(`createUser failed for ${name}`);
    acc.did = created.did;
    writeFileSync(SECRETS, JSON.stringify(accounts, null, 1), { mode: 0o600 });
  }
  const token = await anon.agent.loginUser(acc.email, acc.password);
  console.log(name, "login ok, token length", token.length);
  world[name] = { token, did: acc.did! };
}
writeFileSync(worldOut, JSON.stringify({ executor: url, users: world }), { mode: 0o600 });
process.exit(0);
