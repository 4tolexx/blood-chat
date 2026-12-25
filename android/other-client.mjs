// The other client in the app's tests: it makes and opens accounts with the page's own web/keys.js.
//   node android/other-client.mjs signup  URL NAME PASSWORD
//   node android/other-client.mjs login   URL NAME PASSWORD
//   node android/other-client.mjs recover URL NAME RECOVERY-KEY NEW-PASSWORD
// Prints the account key in hex, and the recovery key if it made one. Needs Node 20.11 and no packages.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as keys from "../web/keys.js";

const wasm = readFileSync(join(import.meta.dirname, "../web/argon2id.wasm"));
await keys.prepare(`data:application/wasm;base64,${wasm.toString("base64")}`);
const [what, url, username, ...rest] = process.argv.slice(2);
const from = `10.${[1, 2, 3].map(() => Math.floor(Math.random() * 256)).join(".")}`;

async function ask(path, body) {
  const res = await fetch(url + path, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": from }, body: JSON.stringify(body) });
  const text = await res.text();
  if (!res.ok) { console.error(`${path}: ${res.status} ${text}`); process.exit(1); }
  return text ? JSON.parse(text) : {};
}

let key, recovery;
if (what === "signup") {
  [key, recovery] = [keys.newAccountKey(), keys.newRecoveryKey()];
  await ask("/register", { username, password: await keys.passwordFor(rest[0], key, username, 1), recovery: await keys.recoveryFor(recovery, key, username, 1) });
} else if (what === "login") {
  const opener = await keys.fromPassword(rest[0], await ask("/login/start", { username }));
  const answer = await ask("/login", { username, secret: opener.secret });
  // NAME can be an email address, too.
  key = await keys.unseal(answer, opener, answer.username);
} else {
  const opener = await keys.fromRecoveryKey(rest[0]);
  const answer = await ask("/recover/start", { username, secret: opener.secret });
  key = await keys.unseal(answer, opener, username);
  recovery = keys.newRecoveryKey();
  const version = answer.key_version;
  await ask("/recover", { username, secret: opener.secret, password: await keys.passwordFor(rest[1], key, username, version), recovery: await keys.recoveryFor(recovery, key, username, version) });
}
console.log(Buffer.from(key).toString("hex"));
if (recovery) console.log(recovery);
