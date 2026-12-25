// The password, the recovery key and the account key, as PROTOCOL.md describes them under "Keys".
// Knows nothing about the page or the server. Whatever the server sends is checked here, and nothing
// falls back to something weaker.

/** The settings for new passwords, and the least we accept from the server for old ones: with less, a
    hacked server could make the login secret cheap to guess from. */
const MEMORY_KIB = 65_536, PASSES = 3;
/** Far more than anyone uses. A server that asks for more only wants to freeze the page. */
const MAX_MEMORY_KIB = 1_048_576, MAX_PASSES = 16;
/** For new passwords. Whoever steals the database can guess offline, and only length stops that. */
export const MIN_PASSWORD = 15;

/** The server sent something that a correct one never sends, so we stopped. */
export class BadServer extends Error {}

const text = new TextEncoder();
const hex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
function unhex(s, length) {
  if (typeof s !== "string" || !/^[0-9a-f]*$/.test(s) || s.length !== length * 2) throw new BadServer("wrong bytes");
  return Uint8Array.from({ length }, (_, i) => parseInt(s.slice(2 * i, 2 * i + 2), 16));
}
const random = (length) => crypto.getRandomValues(new Uint8Array(length));

let compiled;
/** Fetches and compiles Argon2id, once. Call it early, so nobody waits for it. */
export function prepare(url = "/argon2id.wasm") {
  compiled ??= fetch(url).then((r) => r.arrayBuffer()).then((b) => WebAssembly.compile(b));
  compiled.catch(() => { compiled = null; });
  return compiled;
}

async function argon2id(password, salt, memoryKib, passes) {
  // A fresh instance each time: the memory that held the password goes away with it.
  const { exports: wasm } = await WebAssembly.instantiate(await prepare());
  const put = (bytes) => {
    const at = wasm.room(bytes.length);
    new Uint8Array(wasm.memory.buffer, at, bytes.length).set(bytes);
    return [at, bytes.length];
  };
  const out = wasm.room(32);
  if (wasm.argon2id(...put(password), ...put(salt), memoryKib, passes, out) !== 0) throw new Error("Argon2id failed");
  return new Uint8Array(wasm.memory.buffer, out, 32).slice();
}

/** A login secret for the server, and a key of ours that opens the account key. */
async function split(secret, kind) {
  const from = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits", "deriveKey"]);
  const info = (use) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: text.encode(`blood-chat v1 ${kind} ${use}`) });
  return {
    kind,
    secret: hex(await crypto.subtle.deriveBits(info("login"), from, 256)),
    unlock: await crypto.subtle.deriveKey(info("unlock"), from, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
  };
}

/** Turns a password into its secret and key. `settings` is what the server said for this name. */
export async function fromPassword(password, settings) {
  const { memory_kib, passes } = settings;
  if (!Number.isInteger(memory_kib) || !Number.isInteger(passes)) throw new BadServer("no settings");
  if (memory_kib < MEMORY_KIB || passes < PASSES) throw new BadServer("weak settings");
  if (memory_kib > MAX_MEMORY_KIB || passes > MAX_PASSES) throw new BadServer("absurd settings");
  // The same letters can be typed in more than one way, depending on the keyboard.
  const bytes = text.encode(password.normalize("NFKC"));
  return split(await argon2id(bytes, unhex(settings.salt, 16), memory_kib, passes), "password");
}

// Without I, L, O and U, which are read as 1 and 0, or turn into words.
const LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A new recovery key: 160 random bits as 8 groups of 4 letters and digits. */
export function newRecoveryKey() {
  // 256 is a multiple of 32, so every letter is equally likely.
  return Array.from(random(32), (b) => LETTERS[b % 32]).join("").match(/.{4}/g).join("-");
}

/** A recovery key, or a part of one, as someone typed it: without separators, and with lookalikes read as what we wrote. */
export const tidy = (typed) => typed.toUpperCase().replace(/[\s\-–—]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");

/** Whether this can be a recovery key at all. */
export const isRecoveryKey = (typed) => tidy(typed).length === 32 && [...tidy(typed)].every((c) => LETTERS.includes(c));

export async function fromRecoveryKey(typed) {
  if (!isRecoveryKey(typed)) throw new Error("not a recovery key");
  return split(text.encode(tidy(typed)), "recovery");
}

export const newAccountKey = () => random(32);

/** Binds a sealed key to what it is for, whose it is and which version, so the server can't swap it. */
const label = (kind, username, version) => text.encode(`blood-chat v1 account key|${kind}|${username}|${version}`);

/** Encrypts the account key with what `fromPassword` or `fromRecoveryKey` gave. */
export async function seal(accountKey, { kind, unlock }, username, version) {
  const nonce = random(12);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: label(kind, username, version) }, unlock, accountKey);
  return hex(nonce) + hex(sealed);
}

/** The account key from the server's `key_version` and `sealed_key`. */
export async function unseal({ key_version: version, sealed_key }, { kind, unlock }, username) {
  if (!Number.isSafeInteger(version) || version < 1) throw new BadServer("no version");
  const bytes = unhex(sealed_key, 60);
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: label(kind, username, version) }, unlock, bytes.subarray(12)));
  } catch { throw new BadServer("the sealed key doesn't open"); }
}

/** A new password for `username`, ready for the server, with its part for logging in by email. */
export async function passwordFor(password, accountKey, username, version) {
  const got = await half(password, accountKey, username, version);
  return { ...got, memory_kib: MEMORY_KIB, passes: PASSES, by_email: await half(password, accountKey, username, version) };
}

/** The part of a password for one way of logging in. Each has a salt of its own, or the server's answer for
    an email address would show whose it is. */
export async function half(password, accountKey, username, version) {
  const salt = hex(random(16));
  const got = await fromPassword(password, { salt, memory_kib: MEMORY_KIB, passes: PASSES });
  return { salt, secret: got.secret, sealed_key: await seal(accountKey, got, username, version) };
}

/** The same for a recovery key. */
export async function recoveryFor(recoveryKey, accountKey, username, version) {
  const got = await fromRecoveryKey(recoveryKey);
  return { secret: got.secret, sealed_key: await seal(accountKey, got, username, version) };
}

// This browser's copy of the account key, for one account at a time. It is encrypted with a key that the
// browser won't hand out, so a copy of the browser's files doesn't contain it in the clear.

const done = (request) => new Promise((ok, no) => { request.onsuccess = () => ok(request.result); request.onerror = () => no(request.error); });
async function store(mode, work) {
  const opening = indexedDB.open("blood-chat", 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore("keys");
  const db = await done(opening);
  try { return await done(work(db.transaction("keys", mode).objectStore("keys"))); } finally { db.close(); }
}

/** Keeps the account key here, in place of any other. */
export async function keep(username, accountKey, version) {
  const wrap = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const nonce = random(12);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: label("browser", username, version) }, wrap, accountKey);
  await store("readwrite", (s) => s.put({ username, version, wrap, nonce, sealed }, "account"));
}

/** The account key kept here for `username`, with its version, or null. */
export async function kept(username) {
  const found = await store("readonly", (s) => s.get("account"));
  if (found?.username !== username) return null;
  const { version, wrap, nonce, sealed } = found;
  return { version, key: new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: label("browser", username, version) }, wrap, sealed)) };
}

export const forget = () => store("readwrite", (s) => s.clear());
