// Getting into an account and changing its keys: PROTOCOL.md, "Accounts". Knows nothing about the page.
// The password and the keys never go to the server, only what keys.js makes of them.
import { BadServer, MIN_PASSWORD, fromPassword, fromRecoveryKey, isRecoveryKey, keep, kept, newAccountKey, newRecoveryKey, passwordFor, recoveryFor, unseal } from "/keys.js";

/** The server said no, or we did before asking it. `code` says why. */
export class Refused extends Error {
  constructor(code) { super(code); this.code = code; }
}

async function ask(path, body) {
  let res, answer;
  try {
    res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    answer = res.status === 204 ? {} : await res.json();
  } catch { throw new Refused(res ? "server_error" : "offline"); }
  if (!res.ok) throw new Refused(answer.code);
  return answer;
}

/** Names are kept in small letters, and the keys are bound to the name, so it has to be the same here. */
const clean = (name) => name.trim().toLowerCase();

/** Only this side ever sees the password, so nobody else can check it. */
function checkLength(password) { if ([...password].length < MIN_PASSWORD) throw new Refused("short_password"); }

/** Opens the account key the server sent, unless this browser has seen a newer one. */
async function open(answer, opener, username) {
  const key = await unseal(answer, opener, username);
  const known = await kept(username).catch(() => null);
  if (known && known.version > answer.key_version) throw new BadServer("an older key");
  return key;
}

/** Without a place to keep the key, as in some private windows, the account still works. */
const remember = (username, key, version) => keep(username, key, version).catch((e) => console.warn("The account key isn't kept in this browser.", e));

/** `showKey` gets the new recovery key and answers whether the person has saved it. If not, nothing happens. */
export async function signUp(name, password, showKey) {
  const username = clean(name);
  checkLength(password);
  await ask("/register/start", { username });
  const recoveryKey = newRecoveryKey();
  if (!(await showKey(recoveryKey))) return null;
  const key = newAccountKey();
  const user = await ask("/register", { username, password: await passwordFor(password, key, username, 1), recovery: await recoveryFor(recoveryKey, key, username, 1) });
  await remember(username, key, 1);
  return user;
}

export async function logIn(name, password) {
  const username = clean(name);
  const opener = await fromPassword(password, await ask("/login/start", { username }));
  const user = await ask("/login", { username, secret: opener.secret });
  try {
    await remember(username, await open(user, opener, username), user.key_version);
  } catch (e) {
    await fetch("/logout", { method: "POST" }).catch(() => {});
    throw e;
  }
  return user;
}

/** A new password and a new recovery key, for someone who has the old recovery key. */
export async function recover(name, recoveryKey, password, showKey) {
  const username = clean(name);
  if (!isRecoveryKey(recoveryKey)) throw new Refused("bad_recovery_key");
  checkLength(password);
  const opener = await fromRecoveryKey(recoveryKey);
  const answer = await ask("/recover/start", { username, secret: opener.secret });
  const key = await open(answer, opener, username), version = answer.key_version;
  const fresh = newRecoveryKey();
  if (!(await showKey(fresh))) return null;
  const user = await ask("/recover", { username, secret: opener.secret, password: await passwordFor(password, key, username, version), recovery: await recoveryFor(fresh, key, username, version) });
  await remember(username, key, version);
  return user;
}

/** The account key of whoever is logged in, for which they give their password once more. */
async function unlock(username, password) {
  const opener = await fromPassword(password, await ask("/login/start", { username }));
  const answer = await ask("/unlock", { secret: opener.secret });
  return { secret: opener.secret, key: await open(answer, opener, username), version: answer.key_version };
}

export async function changePassword(username, old, password) {
  checkLength(password);
  const { secret, key, version } = await unlock(username, old);
  await ask("/password", { secret, password: await passwordFor(password, key, username, version) });
}

/** Answers false when the person didn't save the new key, and the old one still counts. */
export async function changeRecovery(username, password, showKey) {
  const { secret, key, version } = await unlock(username, password);
  const fresh = newRecoveryKey();
  if (!(await showKey(fresh))) return false;
  await ask("/recovery", { secret, recovery: await recoveryFor(fresh, key, username, version) });
  return true;
}
