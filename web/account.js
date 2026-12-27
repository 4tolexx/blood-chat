// Getting into an account and changing its keys: PROTOCOL.md, "Accounts". Knows nothing about the page.
// The password and the keys never go to the server, only what keys.js makes of them.
import { BadServer, fromPassword, fromRecoveryKey, half, isRecoveryKey, keep, kept, newAccountKey, newRecoveryKey, passwordFor, recoveryFor, unseal } from "/keys.js";
import { prepareList, problemWith } from "/passwords.js";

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

/** What this server offers: whether it sends email, the other services people can log in with, and whether new people can sign up.
    The page is blank until this is known, so it doesn't wait for long. */
export const offers = () => fetch("/ways", { signal: AbortSignal.timeout(3_000) }).then((r) => r.json()).then(({ email, logins, signups }) => ({ email: email === true, logins: logins ?? [], signups: signups !== false }), () => ({ email: false, logins: [], signups: true }));

/** Names are kept in small letters, and the keys are bound to the name, so it has to be the same here. */
const clean = (name) => name.trim().toLowerCase();

/** Only this side ever sees the password, so nobody else can check it. */
async function checkPassword(password, username) {
  // Without the list we would let through what it is there to stop.
  await prepareList().catch(() => { throw new Refused("offline"); });
  const why = problemWith(password, username);
  if (why) throw new Refused(why);
}

/** The server knows better, but by then the person would have saved a recovery key for nothing. */
function checkAddress(email) { if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Refused("bad_email"); }

/** Opens the account key the server sent, unless this browser has seen a newer one. */
async function open(answer, opener, username) {
  const key = await unseal(answer, opener, username);
  const known = await kept(username).catch(() => null);
  if (known && known.version > answer.key_version) throw new BadServer("an older key");
  return key;
}

/** Without a place to keep the key, as in some private windows, the account still works. */
const remember = (username, key, version) => keep(username, key, version).catch((e) => console.warn("The account key isn't kept in this browser.", e));

/** `showKey` gets the new recovery key and whose it is, and answers whether the person has saved it. If not, nothing happens.
    `email` is sent a link, and counts once that is opened. A server that sends no email takes none. */
export async function signUp(name, password, email, showKey) {
  const username = clean(name);
  await checkPassword(password, username);
  checkAddress(email);
  await ask("/register/start", { username });
  const recoveryKey = newRecoveryKey();
  if (!(await showKey(recoveryKey, username))) return null;
  const key = newAccountKey();
  const user = await ask("/register", { username, password: await passwordFor(password, key, username, 1), recovery: await recoveryFor(recoveryKey, key, username, 1), email: email || null });
  await remember(username, key, 1);
  return user;
}

/** `name` is a username or a confirmed email address. */
export async function logIn(name, password) {
  const typed = clean(name);
  const opener = await fromPassword(password, await ask("/login/start", { username: typed }));
  const user = await ask("/login", { username: typed, secret: opener.secret });
  const { username } = user;
  try {
    // Only behind an address may there be another name than the one that was typed.
    if (!typed.includes("@") && username !== typed) throw new BadServer("another name");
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
  await checkPassword(password, username);
  const opener = await fromRecoveryKey(recoveryKey);
  const answer = await ask("/recover/start", { username, secret: opener.secret });
  const key = await open(answer, opener, username), version = answer.key_version;
  const fresh = newRecoveryKey();
  if (!(await showKey(fresh, username))) return null;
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
  await checkPassword(password, username);
  const { secret, key, version } = await unlock(username, old);
  await ask("/password", { secret, password: await passwordFor(password, key, username, version) });
}

/** Answers false when the person didn't save the new key, and the old one still counts. */
export async function changeRecovery(username, password, showKey) {
  const { secret, key, version } = await unlock(username, password);
  const fresh = newRecoveryKey();
  if (!(await showKey(fresh, username))) return false;
  await ask("/recovery", { secret, recovery: await recoveryFor(fresh, key, username, version) });
  return true;
}

// Email.

/** Of whoever is logged in: `email` is the confirmed address and `asked` the one that waits to be confirmed.
    Each can be "". `password` says whether they have one, and `logins` which services they can log in with.
    Null when we can't tell. */
export const addresses = () => fetch("/email").then((r) => (r.ok ? r.json() : null)).catch(() => null);

/** Sends one more link to the address that waits. */
export const confirmAgain = () => ask("/email/again", {});

/** Asks to make `email` the address of the account. It is sent a link. `password` is null for someone who has
    none, which the server takes only until their first address is confirmed. */
export async function changeEmail(username, password, email) {
  if (password === null) return ask("/email", { email: email.trim() });
  const { secret, key, version } = await unlock(username, password);
  await ask("/email", { secret, email: email.trim(), by_email: await half(password, key, username, version) });
}

/** Asks for a link by email: "forgot" for a new password, "device" to try the old one here after others used
    up the tries. The answer never says whether anyone has this name. */
export const askForLink = (what, name) => ask(`/${what}`, { username: clean(name) });

/** These use up the link they came with, and answer with the username it was for. */
export const confirmEmail = async (token) => (await ask("/email/confirm", { token })).username;
export const openDevice = async (token) => (await ask("/device/open", { token })).username;
export const deleteByLink = async (token) => (await ask("/delete/confirm", { token })).username;

/** Whose password a link resets. The link stays good. */
export const checkReset = (token) => ask("/reset/start", { token });

/** A new password and recovery key by email. The account key stays the same if this browser still has it.
    Otherwise there is a new one, because the server can't open the old one either. */
export async function reset(token, password, showKey) {
  const { username, key_version } = await checkReset(token);
  await checkPassword(password, username);
  if (!Number.isSafeInteger(key_version) || key_version < 1) throw new BadServer("no version");
  const known = await kept(username).catch(() => null);
  if (known && known.version > key_version) throw new BadServer("an older key");
  const [key, version] = known?.version === key_version ? [known.key, key_version] : [newAccountKey(), key_version + 1];
  const recoveryKey = newRecoveryKey();
  if (!(await showKey(recoveryKey, username))) return null;
  const user = await ask("/reset", { token, key_version: version, password: await passwordFor(password, key, username, version), recovery: await recoveryFor(recoveryKey, key, username, version) });
  await remember(username, key, version);
  return user;
}

// Logging in with another service, such as Google. It says who someone is, and never learns a key of ours.

/** The address there to go to. With a username and password, coming back connects the service to that account. */
export async function wayTo(service, username, password) {
  const body = username ? { secret: (await unlock(username, password)).secret } : {};
  return (await ask(`/login/${service}`, body)).url;
}

const LOOK_MS = 300, LOOKS = 60;
/** What came of it, for someone who is back: `stage` is "connected", "new" or "proved", or there is a user who is logged in now. */
export async function arrive() {
  for (let i = 0; i < LOOKS; i++) {
    const answer = await ask("/visit", {});
    if (answer.stage !== "waiting") return answer;
    await new Promise((r) => setTimeout(r, LOOK_MS));
  }
  throw new Refused("visit_failed");
}

/** An account for someone new who came from another service. Its recovery key is what opens the account key,
    until they add a password. */
export async function signUpFrom(name, email, showKey) {
  const username = clean(name);
  checkAddress(email);
  await ask("/register/start", { username });
  const recoveryKey = newRecoveryKey();
  if (!(await showKey(recoveryKey, username))) return null;
  const key = newAccountKey();
  const user = await ask("/visit/register", { username, recovery: await recoveryFor(recoveryKey, key, username, 1), email: email || null });
  await remember(username, key, 1);
  return user;
}

export async function disconnect(username, password, service) {
  await ask("/disconnect", { provider: service, secret: (await unlock(username, password)).secret });
}

// Sessions, and the end of an account.

/** Where the account is logged in, the last used first, or null when we can't tell. Times are in milliseconds. */
export const sessions = () => fetch("/sessions").then((r) => (r.ok ? r.json() : null)).then((a) => a?.sessions ?? null, () => null);

export const endSession = (id) => ask("/sessions/end", { id });
export const endOtherSessions = () => ask("/sessions/end-others", {});

/** Whether anyone here has this name. */
export const isPerson = (name) => ask("/person", { username: clean(name) }).then(() => true, (e) => { if (e.code === "no_such_user") return false; throw e; });

/** The address of a service to log in at once more, for someone who has no password to delete their account with. */
export const wayToProve = async (service) => (await ask(`/login/${service}`, { delete: true })).url;

/** Deletes the account for good. Without a password, `arrive` has to have answered "proved" just before. Then a
    server that sends email deletes nothing yet: it sends a link, and this answers with the address it went to. */
export async function deleteAccount(username, password) {
  return (await ask("/delete", password === null ? {} : { secret: (await fromPassword(password, await ask("/login/start", { username }))).secret })).email;
}
