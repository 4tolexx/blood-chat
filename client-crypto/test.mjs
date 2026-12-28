// Checks web/keys.js without a browser. Needs Node 22 and no packages.
//   node client-crypto/test.mjs
// The recipe is worked out a second time here with Node's own cryptography, and Argon2id is compared
// with a hash that OpenSSL made, so a mistake would have to be made twice.
import assert from "node:assert/strict";
import { createDecipheriv, createHash, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as keys from "../web/keys.js";
import * as mls from "../web/mls.js";
import { prepareList, problemWith } from "../web/passwords.js";

const wasm = readFileSync(join(import.meta.dirname, "../web/argon2id.wasm"));
await keys.prepare(`data:application/wasm;base64,${wasm.toString("base64")}`);
mls.initSync({ module: readFileSync(join(import.meta.dirname, "../web/mls.wasm")) });
const hex = (b) => Buffer.from(b).toString("hex");

// openssl kdf -keylen 32 -kdfopt pass:'correct horse' -kdfopt salt:0123456789abcdef -kdfopt memcost:65536 -kdfopt iter:3 -kdfopt lanes:1 ARGON2ID
const HASH = "92599c67f23f1d9dce9b6f0cfb5a9b18ce110336de00799947472465edd9e49a";
const SETTINGS = { salt: hex("0123456789abcdef"), memory_kib: 65536, passes: 3 };
const derive = (from, info) => Buffer.from(hkdfSync("sha256", from, "", info, 32));
function openBySelf(unlock, sealed, label) {
  const b = Buffer.from(sealed, "hex");
  const d = createDecipheriv("aes-256-gcm", unlock, b.subarray(0, 12)).setAAD(Buffer.from(label)).setAuthTag(b.subarray(44));
  return Buffer.concat([d.update(b.subarray(12, 44)), d.final()]);
}
const lies = (work, about) => assert.rejects(work, (e) => e instanceof keys.BadServer && e.message.includes(about), about);

// The bytes of encrypted conversations, as `mls/known.json` has them and the Rust tests expect them.
const bytes = (h) => Buffer.from(h, "hex");
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
/** A length of one or two bytes, as MLS writes it, and then the bytes. */
function sized(b) {
  b = Buffer.from(b); assert.ok(b.length < 16384);
  return Buffer.concat([b.length < 64 ? Buffer.from([b.length]) : Buffer.from([0x40 | (b.length >> 8), b.length & 255]), b]);
}
function identityOf(accountKey) {
  const seed = hkdfSync("sha256", accountKey, "", "blood-chat v1 identity", 32);
  const secret = createPrivateKey({ key: Buffer.concat([bytes("302e020100300506032b657004220420"), Buffer.from(seed)]), format: "der", type: "pkcs8" });
  return { secret, open: createPublicKey(secret).export({ format: "der", type: "spki" }).subarray(-32) };
}
const signedBy = (who, label, b) => Buffer.concat([sized(b), sign(null, Buffer.concat([Buffer.from(label), b]), who.secret)]);
/** Signal's numeric fingerprint, version 0, with the username for the phone number. */
function safetyCode(...people) {
  return people.map(({ name, identity }) => {
    const key = bytes(identity), sha = (...parts) => createHash("sha512").update(Buffer.concat(parts)).digest();
    let h = sha(Buffer.from([0, 0]), key, Buffer.from(name), key);
    for (let i = 1; i < 5200; i++) h = sha(h, key);
    return [0, 5, 10, 15, 20, 25].map((at) => String(h.readUIntBE(at, 5) % 100000).padStart(5, "0")).join("");
  }).sort().join("");
}

/** A browser that saves its state after each call and begins again from it, as if the tab had closed. */
class Tab {
  constructor(name, sleeping = false) { this.name = name; this.account = identityKey(name); this.saved = new Map(); this.device = mls.Device.make(name, this.account, sleeping); this.save(); }
  save() {
    const { put, gone } = this.device.changed();
    for (const k of gone) this.saved.delete(hex(k));
    for (const [k, v] of put) this.saved.set(hex(k), v);
  }
  on(work) {
    const out = work(this.device);
    this.save(); this.device.free();
    this.device = mls.Device.load([...this.saved].map(([k, v]) => [new Uint8Array(bytes(k)), v]), this.name, this.account);
    return out;
  }
}
const identityKey = (name) => new Uint8Array(createHash("sha256").update(name).digest());
const listOf = (version, ...tabs) => tabs[0].device.list(version, tabs.map((t) => ({ key: t.device.key, sleeping: t.device.sleeping, made_at: 1798416000 })));
const says = (body, count = 1) => ({ kind: "message", id: new Uint8Array(randomBytes(16)), body, count });
const troubled = (work, name, message) => assert.throws(work, (e) => e instanceof Error && e.name === name && (message === undefined || e.message === message), `${name} ${message}`);

const tests = {
  async "encrypted conversations work from JavaScript"() {
    const [ada, ada2, ben, ben2] = [new Tab("ada"), new Tab("ada", true), new Tab("ben"), new Tab("ben", true)];
    const lists = [listOf(1, ada, ada2), listOf(4, ben, ben2)];
    const last = (t) => t.on((d) => d.packages(2)).last;
    const c = ada.on((d) => d.create("group", "Family \u{1f600}", [lists[0]], [last(ada2)]));
    assert.deepEqual([c.epoch, c.happened, c.group.length], [0, [], 16]);
    ada.on((d) => d.settle(c.group, true)); assert.equal(ada2.on((d) => d.join(c.welcome)).epoch, 1);
    // Ask, come in from outside, finish, talk.
    const ask = ada.on((d) => d.change(c.group, { do: "ask", user: "ben" }, [lists[1]], [], [])); ada.on((d) => d.settle(c.group, true));
    const enter = ben.on((d) => d.enter(ask.info, lists[1])); ben.on((d) => d.settle(c.group, true));
    assert.deepEqual(ben.on((d) => d.needs(c.group, { do: "even" }, [], [])).map(hex), [hex(ben2.device.key)]);
    troubled(() => ben.device.change(c.group, { do: "even" }, [], [], []), "Missing", "key package");
    const even = ben.on((d) => d.change(c.group, { do: "even" }, [], [last(ben2)], [])); ben.on((d) => d.settle(c.group, true)); ben2.on((d) => d.join(even.welcome));
    for (const t of [ada, ada2]) {
      if (t === ada2) assert.deepEqual(t.on((d) => d.takeIn(c.group, ask.commit)), [{ what: "asked", by: "ada", who: "ben", name: undefined }]);
      assert.equal(t.on((d) => d.takeIn(c.group, enter.commit))[0].what, "entered"); assert.equal(t.on((d) => d.takeIn(c.group, even.commit))[0].what, "joined");
    }
    const quote = { id: new Uint8Array(16).fill(7), n: 2 ** 53 - 1, from: 0, to: 3 }, sent = { ...says("gr\u00fc\u00dfe \u{1f44b}", 41), quote };
    const sealed = ben.on((d) => d.seal(c.group, sent));
    for (const t of [ada, ada2, ben2]) assert.deepEqual(t.on((d) => d.open(c.group, sealed)), { by: "ben", key: ben.device.key, content: { ...sent, target: null } });
    troubled(() => ada.device.open(c.group, sealed), "Unusable"); troubled(() => ben.device.change(c.group, { do: "rename", name: "Mine" }, [], [], []), "Refused", "Admin");
    // What a caller gets wrong is an error, and never a guess.
    for (const bad of [{ ...sent, id: new Uint8Array(15) }, { ...sent, count: -1 }, { ...sent, count: 1.5 }, { ...sent, kind: "note" }, { ...sent, body: 7 }, { ...sent, quote: { ...quote, from: 2 ** 32 } }]) troubled(() => ada.device.seal(c.group, bad), "TypeError");
    troubled(() => ada.device.change(c.group, { do: "add" }, [], [], []), "TypeError"); troubled(() => mls.Device.make("ada", new Uint8Array(31), false), "TypeError");
    // Ben leaves, and ada's browser finishes it.
    const notice = ben.device.leaving(c.group), gone = ada.on((d) => d.change(c.group, { do: "even" }, [], [], [notice])); ada.on((d) => d.settle(c.group, true));
    assert.deepEqual(gone.happened.map((h) => [h.what, h.who]), [["gone", "ben"]]);
    const r = ada.device.roster(c.group);
    assert.deepEqual([r.kind, r.name, r.admins_only, r.people.map((p) => p.name), r.asked, r.devices.length, r.epoch], ["group", "Family \u{1f600}", false, ["ada"], [], 2, 5]);
    ben.on((d) => d.leave(c.group)); troubled(() => ben.device.roster(c.group), "Missing", "group");
  },
  async "lists and safety codes from JavaScript are the known ones"() {
    const known = JSON.parse(readFileSync(join(import.meta.dirname, "mls/known.json"), "utf8"));
    const l = mls.openList(new Uint8Array(bytes(known.list.signed)));
    assert.deepEqual([l.name, hex(l.identity), l.version, l.devices.map((d) => ({ ...d, key: hex(d.key) }))], [known.list.name, known.identity, known.list.version, known.list.devices]);
    const bad = bytes(known.list.signed); bad[20] ^= 1; troubled(() => mls.openList(new Uint8Array(bad)), "Refused", "Signature");
    for (const { a, b, code } of known.safety) assert.equal(mls.safetyCode(b.name, new Uint8Array(bytes(b.identity)), a.name, new Uint8Array(bytes(a.identity))), code);
  },
  async "signed lists, notices and safety codes are the known bytes"() {
    const known = JSON.parse(readFileSync(join(import.meta.dirname, "mls/known.json"), "utf8"));
    const who = identityOf(bytes(known.account_key)), { list, leaving } = known;
    assert.equal(hex(who.open), known.identity);
    const devices = list.devices.map((d) => Buffer.concat([bytes(d.key), Buffer.from([d.sleeping ? 1 : 0]), u64(d.made_at)]));
    const listed = Buffer.concat([sized(list.name), who.open, u64(list.version), sized(Buffer.concat(devices))]);
    assert.equal(hex(signedBy(who, "blood-chat v1 device list", listed)), list.signed);
    const left = Buffer.concat([sized(bytes(leaving.group)), sized(leaving.name), u64(leaving.since)]);
    assert.equal(hex(signedBy(who, "blood-chat v1 leaving", left)), leaving.signed);
    assert.ok(known.safety.length >= 2);
    for (const { a, b, code } of known.safety) assert.equal(safetyCode(a, b), code);
  },
  async "a password becomes what PROTOCOL.md says"() {
    const got = await keys.fromPassword("correct horse", SETTINGS);
    assert.equal(got.secret, hex(derive(Buffer.from(HASH, "hex"), "blood-chat v1 password login")));
    const key = keys.newAccountKey();
    const sealed = await keys.seal(key, got, "ada", 7);
    const unlock = derive(Buffer.from(HASH, "hex"), "blood-chat v1 password unlock");
    assert.equal(hex(openBySelf(unlock, sealed, "blood-chat v1 account key|password|ada|7")), hex(key));
    assert.notEqual(got.secret, hex(unlock));
  },
  async "a recovery key becomes what PROTOCOL.md says"() {
    const got = await keys.fromRecoveryKey("0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ");
    const from = Buffer.from("0123456789ABCDEFGHJKMNPQRSTVWXYZ");
    assert.equal(got.secret, hex(derive(from, "blood-chat v1 recovery login")));
    const key = keys.newAccountKey();
    const sealed = await keys.seal(key, got, "ada", 1);
    assert.equal(hex(openBySelf(derive(from, "blood-chat v1 recovery unlock"), sealed, "blood-chat v1 account key|recovery|ada|1")), hex(key));
  },
  async "the vectors in PROTOCOL.md are true"() {
    const text = readFileSync(join(import.meta.dirname, "../PROTOCOL.md"), "utf8");
    assert.ok(text.includes((await keys.fromPassword("correct horse", SETTINGS)).secret), "password");
    assert.ok(text.includes((await keys.fromRecoveryKey("0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ")).secret), "recovery key");
  },
  async "a new password is long enough and not a common one, as in passwords.json, which the app is held to as well"() {
    const list = readFileSync(join(import.meta.dirname, "../web/common-passwords.txt"), "utf8"), entries = list.trimEnd().split("\n");
    assert.deepEqual(entries, [...new Set(entries)].sort()); assert.ok(entries.every((e) => e === e.toLowerCase().trim() && e));
    assert.equal(problemWith("password"), "", "before the list is here only the length counts");
    await prepareList(`data:text/plain;base64,${Buffer.from(list).toString("base64")}`);
    for (const [password, name, verdict] of JSON.parse(readFileSync(join(import.meta.dirname, "passwords.json"), "utf8"))) assert.equal(problemWith(password, name), verdict, password);
    for (const e of entries) if (e.length >= 8) assert.equal(problemWith(e), "common_password", e);
  },
  async "the same password typed on another keyboard is the same"() {
    const [a, b] = await Promise.all(["caf\u00e9 au lait", "cafe\u0301 au lait"].map((p) => keys.fromPassword(p, SETTINGS)));
    assert.equal(a.secret, b.secret);
  },
  async "recovery keys are random, and forgive how they are typed"() {
    const made = Array.from({ length: 2000 }, keys.newRecoveryKey);
    assert.equal(new Set(made).size, 2000);
    const seen = {};
    for (const k of made) { assert.match(k, /^([0-9A-HJKMNP-TV-Z]{4}-){7}[0-9A-HJKMNP-TV-Z]{4}$/); for (const c of k.replaceAll("-", "")) seen[c] = (seen[c] ?? 0) + 1; }
    // 64,000 letters, so 2,000 of each, give or take 45.
    assert.equal(Object.keys(seen).length, 32);
    for (const n of Object.values(seen)) assert.ok(n > 1700 && n < 2300, `one letter came ${n} times`);
    const want = (await keys.fromRecoveryKey("0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXY1")).secret;
    for (const typed of ["o123 4567 89ab cdef ghjk mnpq rstv wxyl", " O1234567 89ABCDEF\nGHJKMNPQ–RSTVWXYi "]) assert.equal((await keys.fromRecoveryKey(typed)).secret, want);
    for (const typed of ["", "0123", "0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYU", "0123-4567-89AB-CDEF-GHJK-MNPQ-RSTV-WXYZ-0"]) assert.ok(!keys.isRecoveryKey(typed), typed);
  },
  async "a new password uses a new salt and settings we would accept"() {
    const key = keys.newAccountKey();
    const [a, b] = await Promise.all([1, 2].map(() => keys.passwordFor("correct horse", key, "ada", 1)));
    assert.notEqual(a.salt, b.salt); assert.notEqual(a.secret, b.secret); assert.notEqual(a.sealed_key, b.sealed_key);
    for (const part of [a, a.by_email]) {
      const settings = { ...SETTINGS, salt: part.salt };
      assert.equal(hex(await keys.unseal({ key_version: 1, sealed_key: part.sealed_key }, await keys.fromPassword("correct horse", settings), "ada")), hex(key));
    }
    // With one salt for both, the email address would show the username.
    assert.notEqual(a.salt, a.by_email.salt); assert.notEqual(a.secret, a.by_email.secret);
  },
  async "a lying server gets nothing"() {
    const weaker = [{ memory_kib: 65535 }, { memory_kib: 8 }, { passes: 2 }, { passes: 0 }, { memory_kib: -1 }];
    for (const s of weaker) await lies(keys.fromPassword("correct horse", { ...SETTINGS, ...s }), "weak");
    for (const s of [{ memory_kib: 2 ** 32 + 65536 }, { passes: 1e9 }]) await lies(keys.fromPassword("correct horse", { ...SETTINGS, ...s }), "absurd");
    for (const s of [{ memory_kib: "65536" }, { passes: undefined }, { memory_kib: NaN }]) await lies(keys.fromPassword("correct horse", { ...SETTINGS, ...s }), "no settings");
    for (const salt of ["", "00", null, "zz".repeat(16), "00".repeat(17)]) await lies(keys.fromPassword("correct horse", { ...SETTINGS, salt }), "wrong bytes");
  },
  async "a sealed key that was swapped or altered doesn't open"() {
    const key = keys.newAccountKey();
    const mine = await keys.fromPassword("correct horse", SETTINGS), other = await keys.fromRecoveryKey(keys.newRecoveryKey());
    const sealed_key = await keys.seal(key, mine, "ada", 2);
    const answer = { key_version: 2, sealed_key };
    assert.equal(hex(await keys.unseal(answer, mine, "ada")), hex(key));
    await lies(keys.unseal(answer, mine, "ben"), "doesn't open");
    await lies(keys.unseal({ ...answer, key_version: 3 }, mine, "ada"), "doesn't open");
    await lies(keys.unseal(answer, other, "ada"), "doesn't open");
    await lies(keys.unseal(answer, { ...mine, kind: "recovery" }, "ada"), "doesn't open");
    for (let i = 0; i < 120; i += 7) await lies(keys.unseal({ ...answer, sealed_key: sealed_key.slice(0, i) + (sealed_key[i] === "0" ? "1" : "0") + sealed_key.slice(i + 1) }, mine, "ada"), "doesn't open");
    for (const bad of [undefined, "", sealed_key.slice(2), sealed_key + "00"]) await lies(keys.unseal({ ...answer, sealed_key: bad }, mine, "ada"), "wrong bytes");
    for (const key_version of [0, -1, 1.5, "2", undefined]) await lies(keys.unseal({ ...answer, key_version }, mine, "ada"), "no version");
  },
};

console.log(`mls.wasm: ${readFileSync(join(import.meta.dirname, "../web/mls.wasm")).length} bytes`);
console.log(`argon2id.wasm: ${wasm.length} bytes, SHA-256 ${createHash("sha256").update(wasm).digest("hex").slice(0, 16)}…`);
let failed = 0;
for (const [name, run] of Object.entries(tests)) {
  try { await run(); console.log(`ok    ${name}`); } catch (e) { failed++; console.log(`FAIL  ${name}\n${e.stack}`); }
}
console.log(failed ? `${failed} of ${Object.keys(tests).length} failed` : `all ${Object.keys(tests).length} passed`);
process.exit(failed ? 1 : 0);
