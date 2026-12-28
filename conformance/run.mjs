// Black-box checks against a running server. Needs Node 22 and no packages.
//   node conformance/run.mjs ws://127.0.0.1:3000/ws [email|chat|closed]
// The second word runs only what needs email, or only the rest, so that two servers can be checked at once.
// "closed" is for a server with SIGNUPS=off, and needs email and Google as below.
// It creates accounts, so point the server at a throwaway DATABASE.
// With SMTP_PORT it stands in for the email service on that port, and also checks what needs email. Start the
// server with the same SMTP_PORT, and MAIL_FROM=chat@example.com. Without it those checks are left out.
// With GOOGLE_PORT it stands in for Google in the same way: start the server with the same GOOGLE_PORT, and with
// GOOGLE_ID and a GOOGLE_SECRET_FILE that hold what google.mjs says. This part needs email, too.
// Invalid frames go over a plain TCP socket, because a WebSocket client refuses to send them.
import net from "node:net";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { Mailbox, linkOf } from "./mailbox.mjs";
import { Google } from "./google.mjs";

if (typeof WebSocket === "undefined") { console.error(`This needs Node 22 or later. This is Node ${process.version}.`); process.exit(2); }
const url = new URL(process.argv[2] ?? "ws://127.0.0.1:3000/ws");
url.search = "?protocol=2";
const TEXT = 1, BINARY = 2, CONT = 0, CLOSE = 8, PING = 9, PONG = 10;
const MAX = 16384;

function frame(opcode, payload = "", { fin = true, mask = true, rsv = 0 } = {}) {
  const body = Buffer.from(payload);
  const n = body.length;
  const len = n < 126 ? Buffer.from([n]) : n < 65536
    ? Buffer.from([126, n >> 8, n & 255])
    : Buffer.concat([Buffer.from([127, 0, 0, 0, 0]), Buffer.from([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255])]);
  if (!mask) return Buffer.concat([Buffer.from([(fin ? 128 : 0) | rsv | opcode]), len, body]);
  len[0] |= 128;
  const key = randomBytes(4);
  return Buffer.concat([Buffer.from([(fin ? 128 : 0) | rsv | opcode]), len, key, body.map((b, i) => b ^ key[i & 3])]);
}

/** A raw TCP connection with a queue of parsed server frames. */
class Raw {
  constructor() {
    this.buf = Buffer.alloc(0); this.ended = false; this.reset = false; this.waiters = [];
    this.sock = net.connect(Number(url.port || 80), url.hostname);
    this.sock.setNoDelay(true);
    this.sock.on("data", (d) => { this.buf = Buffer.concat([this.buf, d]); this.poke(); });
    this.sock.on("end", () => { this.ended = true; this.poke(); });
    this.sock.on("close", () => { this.ended = true; this.poke(); });
    this.sock.on("error", () => { this.reset = true; this.ended = true; this.poke(); });
  }
  poke() { for (const w of this.waiters.splice(0)) w(); }
  async until(ready, ms = 5000) {
    const stop = Date.now() + ms;
    for (;;) {
      const v = ready();
      if (v !== undefined) return v;
      const left = stop - Date.now();
      if (left <= 0) throw new Error("timed out waiting for the server");
      let t;
      await new Promise((r) => { this.waiters.push(r); t = setTimeout(r, left); });
      clearTimeout(t);
    }
  }
  send(...parts) { this.sock.write(Buffer.concat(parts.map((p) => Buffer.from(p)))); }
  async head() {
    return this.until(() => {
      const i = this.buf.indexOf("\r\n\r\n");
      if (i < 0) { if (this.ended) throw new Error("closed before a response"); return; }
      const h = this.buf.subarray(0, i).toString();
      this.buf = this.buf.subarray(i + 4);
      return h;
    });
  }
  async frame() {
    return this.until(() => {
      const b = this.buf;
      if (b.length >= 2) {
        assert.equal(b[1] & 128, 0, "server frames must not be masked");
        let n = b[1] & 127, at = 2;
        if (n === 126) { if (b.length < 4) return; n = b.readUInt16BE(2); at = 4; }
        else if (n === 127) { if (b.length < 10) return; n = Number(b.readBigUInt64BE(2)); at = 10; }
        if (b.length >= at + n) {
          this.buf = b.subarray(at + n);
          return { fin: !!(b[0] & 128), op: b[0] & 15, body: Buffer.from(b.subarray(at, at + n)) };
        }
      }
      if (this.ended) throw new Error("closed before a frame");
    });
  }
  async text() { const f = await this.frame(); assert.equal(f.op, TEXT); assert.ok(f.fin); return f.body.toString(); }
  async json() { return JSON.parse(await this.text()); }
  /** Checks that nothing arrives for a while. */
  async quiet(ms = 150) {
    await new Promise((r) => setTimeout(r, ms));
    assert.equal(this.buf.length, 0, `unexpected data: ${this.buf.toString()}`);
  }
  say(message) { this.send(frame(TEXT, JSON.stringify(message))); }
  /** One page of the list of conversations. */
  async sync(after = 0) {
    this.say({ type: "sync", after });
    const list = [];
    for (;;) {
      const m = await this.json();
      if (m.type === "sync_done") return { list, ...m };
      assert.equal(m.type, "conversation"); list.push(m);
    }
  }
  /** A stretch of one conversation. */
  async history(conversation, which = {}) {
    this.say({ type: "history", conversation, ...which });
    const m = await this.json();
    assert.equal(m.type, "history", JSON.stringify(m)); assert.equal(m.conversation, conversation);
    assert.deepEqual([m.first, m.last], [m.events[0]?.n ?? 0, m.events.at(-1)?.n ?? 0]);
    return m.events;
  }
  /** Sends one message and returns its ack. */
  async deliver(to, body, client_id = newId()) {
    this.say({ type: "send", client_id, ...(typeof to === "number" ? { conversation: to } : { to }), body });
    return this.acked(client_id);
  }
  async acked(client_id) {
    let m = await this.json();
    // The first message to someone begins the conversation, and that is said first.
    if (m.type === "conversation" && m.last === 0) { this.begun = m; m = await this.json(); }
    assert.equal(m.type, "ack", JSON.stringify(m)); assert.equal(m.client_id, client_id);
    return m;
  }
  /** The conversation that begins with someone's first message. */
  async begins() { const m = await this.json(); assert.deepEqual([m.type, m.last], ["conversation", 0], JSON.stringify(m)); return m; }
  /** How a group now stands, and the event that changed it. */
  async hears() {
    const how = await this.json(); assert.equal(how.type, "conversation", JSON.stringify(how));
    const m = await this.json(); assert.deepEqual([m.type, m.conversation], ["event", how.id], JSON.stringify(m));
    return { how, event: m.event };
  }
  /** Asks for a change of a group: how it then stands, the event and the ack, as far as there are any, or the code of the refusal. */
  async change(type, ask) {
    const client_id = newId(), out = {};
    this.say({ type, client_id, ...ask });
    for (;;) {
      const m = await this.json();
      if (m.type === "conversation") { assert.ok(!out.event, "how it stands comes first"); out.how = m; }
      else if (m.type === "event") out.event = m.event;
      else {
        assert.equal(m.client_id, client_id, JSON.stringify(m));
        if (m.type === "error") return m.code;
        assert.equal(m.type, "ack"); assert.equal(m.n, out.event?.n ?? 0);
        return { ...out, id: m.conversation, n: m.n };
      }
    }
  }
  async closed(code) {
    const f = await this.frame();
    assert.equal(f.op, CLOSE);
    assert.equal(f.body.readUInt16BE(0), code);
    await this.until(() => (this.ended ? true : undefined));
    assert.ok(!this.reset, "connection was reset instead of closed cleanly");
    this.sock.destroy();
  }
}

const base = `http://${url.host}`;
const hex = (n) => randomBytes(n).toString("hex");
/** The server can't tell how a client made its secrets and sealed keys, so here they are made up. */
const secretOf = (words) => createHash("sha256").update(words).digest("hex");
const PASSWORD = "correct horse", RECOVERY = "0123";
const newPassword = (words = PASSWORD) => ({ salt: hex(16), memory_kib: 65536, passes: 3, secret: secretOf(words), sealed_key: hex(60), by_email: byEmail(words) });
/** The same password for logging in with an address, which has a secret of its own. */
const byEmail = (words = PASSWORD) => ({ salt: hex(16), secret: secretOf(`${words} by email`), sealed_key: hex(60) });
const newRecovery = (words = RECOVERY) => ({ secret: secretOf(words), sealed_key: hex(60) });
const logIn = (username, password = PASSWORD, headers) => post("/login", { username, secret: secretOf(password) }, headers);
const register = (username, headers, change = {}) => post("/register", { username, password: newPassword(), recovery: newRecovery(), ...(mailbox && { email: newAddress() }), ...change }, headers);
const newName = () => `t_${randomBytes(8).toString("hex")}`;
/** Every request seems to come from another address, so that the limits for one address don't apply. */
const somewhere = () => `10.${[...randomBytes(3)].join(".")}`;
/** A JSON POST. `body` may be a string to send as it is. */
const post = (path, body = {}, headers = {}) => fetch(base + path, {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Forwarded-For": somewhere(), ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const me = (cookie) => fetch(`${base}/me`, { headers: cookie ? { Cookie: cookie } : {} });
const cookieOf = (r) => r.headers.get("set-cookie").split(";")[0];
const deviceOf = (r) => r.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("device="));
async function refused(response, status, code) {
  const r = await response;
  assert.equal(r.status, status);
  assert.equal(r.headers.get("set-cookie"), null, "a refusal must not set a cookie");
  assert.equal((await r.json()).code, code);
  return r;
}
/** A new account. On a server with email it has an address, which isn't confirmed yet. */
async function begin(username = newName(), change = {}) {
  const password = newPassword(), recovery = newRecovery(), email = change.email ?? (mailbox ? newAddress() : undefined);
  let r;
  // The checks need more accounts than the server lets anyone create at once.
  while ((r = await register(username, {}, { ...change, password, recovery, email })).status === 429) await new Promise((ok) => setTimeout(ok, 500));
  assert.equal(r.status, 201);
  return { username, password, recovery, email, cookie: cookieOf(r), response: r };
}
/** The same, ready to chat: where there is email, with its address confirmed. */
async function signUp(username, change) {
  const user = await begin(username, change);
  if (mailbox) assert.equal((await post("/email/confirm", { token: linkOf(await mailbox.next(user.email, "Confirm"), "confirm") })).status, 200);
  return user;
}

const newId = () => randomBytes(8).toString("hex");
let session, myself; // Cookie and name of the account the framing checks use.
/** A `send` to ourselves, as text, and a check that exactly this body was stored. */
function note(body) {
  const client_id = newId();
  return {
    text: JSON.stringify({ type: "send", client_id, to: myself, body }),
    async arrived(c) {
      const { conversation, n } = await c.acked(client_id);
      const [event] = await c.history(conversation, { after: n - 1, limit: 1 });
      assert.equal(event.n, n); assert.equal(event.body, body);
    },
  };
}
const KEY = "dGhlIHNhbXBsZSBub25jZQ==";
const request = (headers = {}, path = url.pathname + url.search) => {
  const h = { Host: url.host, Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": KEY, "Sec-WebSocket-Version": "13", Cookie: session, ...headers };
  return `GET ${path} HTTP/1.1\r\n` + Object.entries(h).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}\r\n`).join("") + "\r\n";
};
async function open(extra = "", cookie = session) {
  const c = new Raw();
  c.send(request({ Cookie: cookie }), extra);
  const head = await c.head();
  assert.match(head, /^HTTP\/1\.1 101 /);
  return c;
}
/** A connection with the whole list, so what is new reaches it. */
async function openLive(cookie) {
  const c = await open("", cookie);
  c.list = [];
  let at = 0, page;
  do { page = await c.sync(at); c.list.push(...page.list); at = page.last; } while (page.more);
  return c;
}
/** Closes, and returns once the server has dealt with it. */
async function leave(c) { c.send(frame(CLOSE, Buffer.from([3, 232]))); await c.closed(1000); }
const presence = (user, online) => ({ type: "presence", user: user.username, online });
const read = (conversation, by, up_to) => ({ type: "read", conversation, by: by.username, up_to });
/** Which conversation, and which number in it. */
const numbered = ({ conversation, n, event }) => [conversation, n ?? event.n];
/** What the first conversation in a list says about someone in it. */
const person = (c, { username }) => { const { user, role, ...rest } = c.list[0].members.find((m) => m.user === username); return rest; };
/** Someone who has read nothing, and whether they are online if that may be known. */
const here = (online) => ({ read: 0, ...(online !== undefined && { online }) });
/** Two new people who have written to each other, and are both offline again. */
async function friends() {
  const ada = await signUp(), ben = await signUp();
  const a = await open("", ada.cookie), b = await open("", ben.cookie);
  const { conversation } = await a.deliver(ben.username, "hi");
  assert.deepEqual([conversation, 2], (({ conversation, n }) => [conversation, n])(await b.deliver(ada.username, "hello")));
  await leave(a); await leave(b);
  return { ada, ben, id: conversation };
}

/** Lets two people write to each other, whom nobody is connected for. */
async function befriend(ada, ben) {
  const a = await open("", ada.cookie), b = await open("", ben.cookie);
  await a.deliver(ben.username, "hi"); await b.deliver(ada.username, "hello");
  await leave(a); await leave(b);
}
/** Ada's group with these friends of hers, everyone connected. Answers their connections and the group. */
async function group(ada, ...friends) {
  for (const f of friends) await befriend(ada, f);
  const a = await openLive(ada.cookie), all = [a];
  for (const f of friends) { all.push(await openLive(f.cookie)); assert.deepEqual(await a.json(), presence(f, true)); }
  const { id } = await a.change("create", { name: "Trip" });
  for (const [i, f] of friends.entries()) {
    assert.equal((await a.change("add", { conversation: id, user: f.username })).event.kind, "added");
    for (const c of all.slice(1, i + 2)) await c.hears();
  }
  return { id, all };
}
const removeAccount = async ({ cookie }) => assert.equal((await post("/delete", { secret: secretOf(PASSWORD) }, { Cookie: cookie })).status, 204);
/** What a group's events say, one line each. */
const lines = (events, ...people) => events.map((e) => {
  const name = (u) => "abcd"[people.findIndex((p) => p.username === u)] ?? u;
  return [e.n, e.kind, name(e.by), ...(e.user ? [name(e.user)] : []), ...(e.target ? [`#${e.target}`] : []), ...(e.body ? [e.body] : [])].join(" ");
});

const mailbox = process.env.SMTP_PORT ? await Mailbox.open(Number(process.env.SMTP_PORT)) : null;
const google = process.env.GOOGLE_PORT ? await Google.open(Number(process.env.GOOGLE_PORT)) : null;
const newAddress = () => `${newName()}@example.org`;
/** The confirmed address of someone, and the one they have asked for. */
const emailOf = async (cookie) => { const { email, asked } = await waysOf(cookie); return { email, asked }; };
const waysOf = async (cookie) => (await fetch(`${base}/email`, { headers: { Cookie: cookie } })).json();
/** What a server says to someone who wants to chat. */
async function knock(cookie) {
  const c = new Raw();
  c.send(request({ Cookie: cookie }));
  const head = await c.head();
  c.sock.destroy();
  return Number(head.split(" ")[1]);
}
const setEmail = (cookie, email, change = {}) => post("/email", { secret: secretOf(PASSWORD), email, by_email: byEmail(), ...change }, { Cookie: cookie });
/** Asks for a link and answers its token. */
async function linkFor(path, username, email, subject, kind) {
  assert.equal((await post(path, { username })).status, 204);
  return linkOf(await mailbox.next(email, subject), kind);
}
const resetLink = (name, email) => linkFor("/forgot", name, email, "new password", "reset");
const deviceLink = (name, email) => linkFor("/device", name, email, "Log in", "device");
/** Uses up the guesses that strangers have at one name. */
async function lockOut(name) {
  for (let i = 0; i < 40; i++) await logIn(name, "wrong horse", { "X-Forwarded-For": `10.99.${randomBytes(1)[0]}.${i}` });
  await refused(logIn(name), 429, "too_many_attempts");
}

const tests = {
  async "register, look up, log out"() {
    const { username, cookie, response } = await signUp();
    const set = response.headers.get("set-cookie");
    assert.match(set, /^session=[0-9a-f]{64};/); assert.match(set, /HttpOnly/i); assert.match(set, /SameSite=Lax/i);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const user = await response.json();
    assert.equal(user.username, username);
    assert.deepEqual(await (await me(cookie)).json(), { ...user, must_confirm: false });
    const out = await post("/logout", "", { Cookie: cookie });
    assert.equal(out.status, 204); assert.match(out.headers.get("set-cookie"), /^session=;.*Max-Age=0/i);
    await refused(me(cookie), 401, "not_logged_in");
  },
  async "log in again, whatever the case of the name"() {
    const { username, cookie } = await signUp();
    const r = await logIn(username.toUpperCase());
    assert.equal(r.status, 200);
    assert.notEqual(cookieOf(r), cookie);
    assert.equal((await (await me(cookieOf(r))).json()).username, username);
    assert.equal((await me(cookie)).status, 200, "the first session still works");
  },
  async "logging in over a session ends it, and its connections, but a failed login doesn't"() {
    const { username, cookie } = await signUp(), other = await signUp();
    const c = await open("", cookie);
    await refused(logIn(username, "wrong horse", { Cookie: cookie }), 401, "wrong_login");
    assert.equal((await me(cookie)).status, 200);
    const r = await logIn(other.username, PASSWORD, { Cookie: cookie });
    assert.equal(r.status, 200);
    await c.closed(4001);
    await refused(me(cookie), 401, "not_logged_in");
    assert.equal((await (await me(cookieOf(r))).json()).username, other.username);
    assert.equal((await me(other.cookie)).status, 200, "their session elsewhere goes on");
  },
  async "bad accounts are refused with a reason"() {
    const { username } = await signUp();
    await refused(register(username.toUpperCase()), 409, "username_taken");
    await refused(register("a b"), 422, "bad_username");
    const wrong = [{ salt: hex(15) }, { memory_kib: 65535 }, { memory_kib: 2 ** 21 }, { passes: 2 }, { passes: 17 }, { secret: hex(31) }, { secret: "zz".repeat(32) }, { sealed_key: hex(59) }];
    for (const change of wrong) await refused(register(newName(), {}, { password: { ...newPassword(), ...change } }), 422, "bad_keys");
    for (const change of [{ secret: "" }, { sealed_key: hex(61) }]) await refused(register(newName(), {}, { recovery: { ...newRecovery(), ...change } }), 422, "bad_keys");
    await refused(logIn(username, "wrong horse"), 401, "wrong_login");
    await refused(logIn(newName()), 401, "wrong_login");
    for (const body of ["", "{", "[]", "{}", '{"username":"ada"}', '{"username":1,"secret":2}']) {
      await refused(post("/login", body), 400, "bad_request");
    }
    await refused(post("/login", {}, { "Content-Type": "text/plain" }), 415, "not_json");
    assert.equal((await post("/login", "x".repeat(5000))).status, 413);
    await refused(me(), 401, "not_logged_in");
    await refused(me("session=" + "0".repeat(64)), 401, "not_logged_in");
  },
  async "a login hands back the settings and the sealed key, unchanged"() {
    const { username, password } = await signUp();
    const start = await post("/login/start", { username: username.toUpperCase() });
    assert.equal(start.status, 200); assert.equal(start.headers.get("cache-control"), "no-store");
    assert.deepEqual(await start.json(), { salt: password.salt, memory_kib: 65536, passes: 3 });
    const user = await (await logIn(username)).json();
    assert.equal(user.username, username); assert.equal(user.key_version, 1); assert.equal(user.sealed_key, password.sealed_key);
  },
  async "asking for the settings of an unknown name looks the same, each time"() {
    const username = newName();
    const ask = async (name) => (await post("/login/start", { username: name })).json();
    const first = await ask(username);
    assert.match(first.salt, /^[0-9a-f]{32}$/); assert.equal(first.memory_kib, 65536); assert.equal(first.passes, 3);
    assert.deepEqual(await ask(username.toUpperCase()), first);
    assert.notEqual((await ask(newName())).salt, first.salt);
  },
  async "a name can be looked at before signing up"() {
    const { username } = await signUp();
    assert.equal((await post("/register/start", { username: newName() })).status, 204);
    await refused(post("/register/start", { username }), 409, "username_taken");
    await refused(post("/register/start", { username: "é" }), 422, "bad_username");
  },
  async "changing the password needs the old one, and ends every other session"() {
    const { username, cookie } = await signUp(), other = cookieOf(await logIn(username));
    const here = await open("", cookie), there = await open("", other), password = newPassword("new horse");
    const change = (secret, headers = { Cookie: cookie }, to = password) => post("/password", { secret: secretOf(secret), password: to }, headers);
    await refused(change(PASSWORD, {}), 401, "not_logged_in");
    await refused(change("wrong horse"), 401, "wrong_login");
    await refused(change(PASSWORD, { Cookie: cookie }, { ...password, passes: 1 }), 422, "bad_keys");
    assert.equal((await me(other)).status, 200, "a refused change ended a session");
    assert.equal((await change(PASSWORD)).status, 204);
    await there.closed(4001);
    await refused(me(other), 401, "not_logged_in");
    assert.equal((await me(cookie)).status, 200);
    assert.equal((await here.sync()).type, "sync_done");
    here.sock.destroy();
    await refused(logIn(username), 401, "wrong_login");
    assert.equal((await (await logIn(username, "new horse")).json()).sealed_key, password.sealed_key);
  },
  async "a new recovery key needs the password, and replaces the old one"() {
    const { username, cookie, password } = await signUp(), recovery = newRecovery("4567");
    const start = (words) => post("/recover/start", { username, secret: secretOf(words) });
    const Cookie = cookie;
    await refused(post("/unlock", { secret: secretOf("wrong horse") }, { Cookie }), 401, "wrong_login");
    assert.deepEqual(await (await post("/unlock", { secret: secretOf(PASSWORD) }, { Cookie })).json(), { key_version: 1, sealed_key: password.sealed_key });
    await refused(post("/unlock", { secret: secretOf(PASSWORD) }), 401, "not_logged_in");
    await refused(post("/recovery", { secret: secretOf("wrong horse"), recovery }, { Cookie }), 401, "wrong_login");
    await refused(post("/recovery", { secret: secretOf(PASSWORD), recovery }), 401, "not_logged_in");
    assert.equal((await start(RECOVERY)).status, 200);
    assert.equal((await post("/recovery", { secret: secretOf(PASSWORD), recovery }, { Cookie })).status, 204);
    await refused(start(RECOVERY), 401, "wrong_recovery");
    assert.deepEqual(await (await start("4567")).json(), { key_version: 1, sealed_key: recovery.sealed_key });
    assert.equal((await me(cookie)).status, 200);
  },
  async "a recovery key gives a new password, once, and ends every session"() {
    const { username, cookie, recovery } = await signUp();
    const c = await open("", cookie), password = newPassword("new horse"), next = newRecovery("4567");
    const recover = (words, change = {}) => post("/recover", { username, secret: secretOf(words), password, recovery: next, ...change });
    assert.deepEqual(await (await post("/recover/start", { username, secret: secretOf(RECOVERY) })).json(), { key_version: 1, sealed_key: recovery.sealed_key });
    await refused(recover("89AB"), 401, "wrong_recovery");
    await refused(recover(PASSWORD), 401, "wrong_recovery");
    await refused(recover(RECOVERY, { password: { ...password, salt: "" } }), 422, "bad_keys");
    await refused(recover(RECOVERY, { recovery: { ...next, secret: "" } }), 422, "bad_keys");
    await refused(post("/recover/start", { username: newName(), secret: secretOf(RECOVERY) }), 401, "wrong_recovery");
    assert.equal((await me(cookie)).status, 200, "a refused recovery ended a session");
    const r = await recover(RECOVERY);
    assert.equal(r.status, 200); assert.equal((await r.json()).username, username);
    await c.closed(4001);
    await refused(me(cookie), 401, "not_logged_in");
    assert.equal((await me(cookieOf(r))).status, 200);
    await refused(recover(RECOVERY), 401, "wrong_recovery");
    await refused(logIn(username), 401, "wrong_login");
    assert.equal((await (await logIn(username, "new horse")).json()).sealed_key, password.sealed_key);
  },
  async "guesses count together, whichever way they are made"() {
    const { username, cookie } = await signUp(), from = { "X-Forwarded-For": "192.0.2.67", Cookie: cookie };
    const secret = secretOf("wrong horse");
    await refused(post("/login", { username, secret }, from), 401, "wrong_login");
    await refused(post("/recover/start", { username, secret }, from), 401, "wrong_recovery");
    await refused(post("/unlock", { secret }, from), 401, "wrong_login");
    await refused(post("/password", { secret, password: newPassword() }, from), 401, "wrong_login");
    await refused(post("/recovery", { secret, recovery: newRecovery() }, from), 401, "wrong_login");
    await refused(post("/recover", { username, secret, password: newPassword(), recovery: newRecovery() }, from), 429, "too_many_attempts");
    await refused(post("/unlock", { secret: secretOf(PASSWORD) }, from), 429, "too_many_attempts");
  },
  async "another site can't act for a user"() {
    const Origin = "http://evil.example";
    const { username, cookie } = await signUp();
    await refused(logIn(username, PASSWORD, { Origin }), 403, "bad_origin");
    await refused(register(newName(), { Origin }), 403, "bad_origin");
    for (const path of ["/logout", "/register/start", "/login/start", "/recover/start", "/recover", "/unlock", "/password", "/recovery", "/email", "/email/again", "/email/confirm", "/forgot", "/reset/start", "/reset", "/device", "/device/open"]) await refused(post(path, {}, { Origin, Cookie: cookie }), 403, "bad_origin");
    assert.equal((await me(cookie)).status, 200);
  },
  async "guessing one account's password is slowed down, without locking its owner out"() {
    const { username } = await signUp();
    // Whatever the client claims comes before the address that the proxy adds.
    const from = () => ({ "X-Forwarded-For": `${somewhere()}, 192.0.2.66` });
    for (let i = 0; i < 5; i++) await refused(logIn(username, "wrong horse", from()), 401, "wrong_login");
    const r = await refused(logIn(username, PASSWORD, from()), 429, "too_many_attempts");
    assert.ok(Number(r.headers.get("retry-after")) > 0);
    assert.equal((await logIn(username)).status, 200);
  },
  async "one address can't create accounts without end"() {
    // One customer can have a whole /48.
    let refusals = 0;
    for (let i = 0; i < 12; i++) refusals += (await register(newName(), { "X-Forwarded-For": `2001:db8:7:${i}::1` })).status === 429;
    assert.equal(refusals, 2);
    assert.equal((await register(newName(), { "X-Forwarded-For": "2001:db8:8::1" })).status, 201);
  },
  async "many addresses guessing together can't lock out an owner who was here before, or has the recovery key"() {
    const { username, response, cookie } = await signUp();
    const device = response.headers.getSetCookie().find((c) => c.startsWith("device="))?.split(";")[0];
    assert.ok(device, "no device cookie");
    for (let i = 0; i < 40; i++) await logIn(username, "wrong horse", { "X-Forwarded-For": `192.0.3.${i >> 2}` });
    await refused(logIn(username), 429, "too_many_attempts");
    assert.equal((await logIn(username, PASSWORD, { Cookie: device })).status, 200);
    assert.equal((await post("/unlock", { secret: secretOf(PASSWORD) }, { Cookie: cookie })).status, 200);
    assert.equal((await post("/recover/start", { username, secret: secretOf(RECOVERY) })).status, 200);
    // It opens nothing by itself, is good for one name, and has the same five guesses as an address.
    await refused(me(device), 401, "not_logged_in");
    const other = await signUp();
    for (let i = 0; i < 40; i++) await logIn(other.username, "wrong horse", { "X-Forwarded-For": `192.0.4.${i >> 2}` });
    await refused(logIn(other.username, PASSWORD, { Cookie: device }), 429, "too_many_attempts");
    for (const bad of ["device=", "device=.", `${device.slice(0, -1)}${device.endsWith("0") ? "1" : "0"}`]) await refused(logIn(username, PASSWORD, { Cookie: bad }), 429, "too_many_attempts");
    for (let i = 0; i < 4; i++) await refused(logIn(username, "wrong horse", { Cookie: device }), 401, "wrong_login");
    await refused(logIn(username, PASSWORD, { Cookie: device }), 429, "too_many_attempts");
  },
  async "more visitors than the server keeps count of can't lock anyone out"() {
    const { username } = await signUp();
    let next = 0;
    await Promise.all(Array.from({ length: 50 }, async () => {
      while (next < 10_100) { const i = next++; await (await post("/login", { username: `nobody_${i}`, secret: secretOf("x") }, { "X-Forwarded-For": `2001:db8:9:${i.toString(16)}::1` })).arrayBuffer(); }
    }));
    assert.equal((await logIn(username)).status, 200);
  },
  async "every answer says how a browser may use it"() {
    const { response } = await signUp();
    for (const r of [response, await fetch(base), await me(), await fetch(`${base}/nope`), await post("/logout", "")]) {
      assert.equal(r.headers.get("x-content-type-options"), "nosniff", r.url);
      assert.equal(r.headers.get("cross-origin-resource-policy"), "same-origin", r.url);
    }
    const page = (await fetch(base)).headers;
    assert.equal(page.get("cross-origin-opener-policy"), "same-origin");
    assert.match(page.get("permissions-policy"), /camera=\(\)/);
  },
  async "a WebSocket needs a session and the right origin"() {
    const { cookie } = await signUp();
    await post("/logout", "", { Cookie: cookie });
    const cases = [
      [{ Cookie: null }, 401], [{ Cookie: "session=nonsense" }, 401], [{ Cookie: cookie }, 401],
      [{ Origin: "http://evil.example" }, 403], [{ Origin: "null" }, 403], [{ Origin: base }, 101],
    ];
    for (const [headers, status] of cases) {
      const c = new Raw(); c.send(request(headers));
      assert.match(await c.head(), new RegExp(`^HTTP/1\\.1 ${status} `), JSON.stringify(headers));
      c.sock.destroy();
    }
  },
  async "handshake returns the RFC 6455 accept key"() {
    const c = new Raw(); c.send(request());
    const want = createHash("sha1").update(KEY + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    assert.match(await c.head(), new RegExp(`Sec-WebSocket-Accept: ${want.replace(/[+/=]/g, "\\$&")}`, "i"));
    c.sock.destroy();
  },
  async "plain HTTP still works"() {
    const r = await fetch(`http://${url.host}/healthz`);
    assert.equal(r.status, 200); assert.equal(await r.text(), "ok\n");
    assert.equal((await fetch(`http://${url.host}/nope`)).status, 404);
  },
  async "bad upgrades are refused with a reason"() {
    for (const [headers, status] of [[{ "Sec-WebSocket-Version": "8" }, 426], [{ Upgrade: null, Connection: null }, 426], [{ "Sec-WebSocket-Key": "short" }, 400], [{ "Sec-WebSocket-Key": null }, 400]]) {
      const c = new Raw(); c.send(request(headers));
      assert.match(await c.head(), new RegExp(`^HTTP/1\\.1 ${status} `), JSON.stringify(headers));
      c.sock.destroy();
    }
  },
  async "a real WebSocket client, then a clean close"() {
    const ws = new WebSocket(url, { headers: { Cookie: session } });
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
    for (const body of ["hello", "héllo 👋", "x".repeat(4096)]) {
      const got = new Promise((r) => { ws.onmessage = (e) => r(JSON.parse(e.data)); });
      ws.send(JSON.stringify({ type: "send", client_id: "ws" + body.length, to: myself, body }));
      const ack = await got;
      assert.equal(ack.type, "ack"); assert.equal(ack.client_id, "ws" + body.length);
      assert.ok(Math.abs(Date.now() - ack.created_at) < 5000);
    }
    const closed = new Promise((r) => { ws.onclose = r; });
    ws.close(1000);
    const e = await closed;
    assert.equal(e.code, 1000); assert.ok(e.wasClean);
  },
  async "a frame sent in the same packet as the upgrade is answered"() {
    const n = note("early");
    const c = await open(frame(TEXT, n.text));
    await n.arrived(c);
    c.sock.destroy();
  },
  async "half a frame with the upgrade, the rest later"() {
    const n = note("split"), f = frame(TEXT, n.text);
    const c = await open(f.subarray(0, 4));
    await new Promise((r) => setTimeout(r, 50));
    c.send(f.subarray(4));
    await n.arrived(c);
    c.sock.destroy();
  },
  async "one byte at a time"() {
    const c = await open(), n = note("slow é");
    for (const b of frame(TEXT, n.text)) { c.send([b]); await new Promise((r) => setTimeout(r, 1)); }
    await n.arrived(c);
    c.sock.destroy();
  },
  async "fragments join, with a ping answered between them"() {
    const c = await open(), n = note("é");
    const e = Buffer.from(n.text), cut = e.indexOf(Buffer.from("é")) + 1; // Inside the character.
    c.send(frame(TEXT, e.subarray(0, cut), { fin: false }), frame(PING, "hb"), frame(CONT, e.subarray(cut)));
    const pong = await c.frame();
    assert.equal(pong.op, PONG); assert.equal(pong.body.toString(), "hb");
    await n.arrived(c);
    c.sock.destroy();
  },
  async "two people chat, and every device hears about it"() {
    const ada = await signUp(), ben = await signUp();
    const [a1, a2, b1, b2] = await Promise.all([ada, ada, ben, ben].map((u) => openLive(u.cookie)));
    const { conversation, n, created_at } = await a1.deliver(ben.username.toUpperCase(), "hi \"ben\"\n👋", "c1");
    assert.equal(n, 1);
    const want = { type: "event", conversation, event: { n, kind: "message", by: ada.username, at: created_at, body: "hi \"ben\"\n👋" } };
    const both = [ada, ben].map((u) => ({ user: u.username, role: "member", read: 0 }));
    const begun = { type: "conversation", id: conversation, kind: "pair", name: "", role: "member", first: 1, last: 0, read: 0, hides: 0, members: both };
    assert.deepEqual(a1.begun, begun);
    for (const c of [a2, b1, b2]) { assert.deepEqual(await c.begins(), begun); assert.deepEqual(await c.json(), want); }
    // By the conversation, or by who is in it.
    const back = await b1.deliver(conversation, "hello ada", "c1");
    assert.deepEqual([back.conversation, back.n], [conversation, 2]);
    for (const c of [a1, a2, b2]) assert.equal((await c.json()).event.body, "hello ada");
    // Now that both have written, each hears that the other is here.
    for (const c of [a1, a2]) assert.deepEqual(await c.json(), presence(ben, true));
    for (const c of [b1, b2]) assert.deepEqual(await c.json(), presence(ada, true));
    // Sending again changes nothing, whatever the text is now.
    assert.deepEqual(await a2.deliver(ben.username, "different", "c1"), { type: "ack", client_id: "c1", conversation, n, created_at });
    await Promise.all([a1, a2, b1, b2].map((c) => c.quiet()));
    for (const c of [a1, a2, b1, b2]) c.sock.destroy();
  },
  async "the list tells of news, and history brings it"() {
    const { ada, ben, id } = await friends();
    const a = await openLive(ada.cookie);
    for (let i = 3; i <= 230; i++) a.say({ type: "send", client_id: `m${i}`, conversation: id, body: `n${i}` });
    for (let i = 3; i <= 230; i++) assert.equal((await a.acked(`m${i}`)).n, i);
    const b = await openLive(ben.cookie), [c] = b.list;
    assert.deepEqual(await a.json(), presence(ben, true));
    assert.equal(b.list.length, 1);
    assert.deepEqual([c.id, c.kind, c.name, c.role, c.first, c.last, c.read, c.hides, c.unread], [id, "pair", "", "member", 1, 230, 0, 0, 100]);
    assert.equal(c.newest.body, "n230"); assert.equal(c.newest.n, 230);
    assert.deepEqual(person(b, ada), here(true)); assert.deepEqual(person(b, ben), here());
    // While he asks, something new comes. He can tell it by its number.
    const got = await b.history(id, { limit: 100 });
    await a.deliver(id, "live");
    assert.equal((await b.json()).event.n, 231);
    for (let i = 0; i < 2; i++) got.unshift(...await b.history(id, { before: got[0].n, limit: 100 }));
    assert.deepEqual(got.map((e) => e.n), Array.from({ length: 230 }, (_, i) => i + 1));
    assert.deepEqual(got.map((e) => e.body).slice(2), Array.from({ length: 228 }, (_, i) => `n${i + 3}`));
    // The other way round, and with nothing there.
    assert.deepEqual((await b.history(id, { after: 229 })).map((e) => e.body), ["n230", "live"]);
    assert.deepEqual((await b.history(id, { after: 0, limit: 2 })).map((e) => e.n), [1, 2]);
    assert.equal((await b.history(id)).length, 50);
    assert.deepEqual([...await b.history(id, { after: 231 }), ...await b.history(id, { before: 1 })], []);
    a.sock.destroy(); b.sock.destroy();
  },
  async "a group from beginning to end"() {
    const ada = await signUp(), ben = await signUp();
    await befriend(ada, ben);
    const a = await openLive(ada.cookie), a2 = await openLive(ada.cookie), b = await openLive(ben.cookie);
    for (const c of [a, a2]) assert.deepEqual(await c.json(), presence(ben, true));
    const made = await a.change("create", { name: "Trip to Róma" }), id = made.id;
    const person = (u, role, read = 0) => ({ user: u.username, role, read });
    const stands = { type: "conversation", id, kind: "group", name: "Trip to Róma", hides: 0, read: 0 };
    assert.deepEqual(made.how, { ...stands, role: "admin", first: 1, last: 0, members: [person(ada, "admin")] });
    assert.deepEqual({ ...made.event, at: 0 }, { n: 1, kind: "created", by: ada.username, at: 0, body: "Trip to Róma" });
    assert.equal((await a2.hears()).event.n, 1);
    const added = await a.change("add", { conversation: id, user: ben.username.toUpperCase() }), both = [person(ada, "admin"), person(ben, "member", 1)];
    assert.deepEqual(added.how, { ...stands, role: "admin", first: 1, last: 1, members: both });
    await a2.hears();
    const his = await b.hears();
    // Being in it together doesn't say who is online: that is in the conversation of the two.
    assert.deepEqual(his.how, { ...stands, role: "member", first: 2, last: 1, read: 1, members: both });
    assert.deepEqual({ ...his.event, at: 0 }, { n: 2, kind: "added", by: ada.username, at: 0, user: ben.username });
    // Messages, answers, typing and read positions work as they do between two.
    assert.equal((await b.deliver(id, "hello all")).n, 3);
    for (const c of [a, a2]) assert.equal((await c.json()).event.body, "hello all");
    a.say({ type: "typing", conversation: id }); assert.deepEqual(await b.json(), { type: "typing", conversation: id, by: ada.username });
    a.say({ type: "read", conversation: id, up_to: 3 });
    for (const c of [a, a2, b]) assert.deepEqual(await c.json(), read(id, ada, 3));
    // An admin can delete what others wrote.
    a.say({ type: "delete", client_id: "d", conversation: id, n: 3 }); assert.equal((await a.acked("d")).n, 4);
    for (const c of [a2, b]) assert.deepEqual(lines([(await c.json()).event], ada, ben), ["4 delete a #3"]);
    assert.equal((await b.history(id, { after: 2, limit: 1 }))[0].deleted, "admin");
    const renamed = await a.change("rename", { conversation: id, name: "Róma" });
    assert.equal(renamed.how.name, "Róma"); assert.deepEqual(lines([renamed.event], ada), ["5 renamed a Róma"]);
    assert.equal((await b.hears()).how.name, "Róma"); await a2.hears();
    // The same name again is nothing new.
    assert.deepEqual(await a.change("rename", { conversation: id, name: "Róma" }), { id, n: 0 });
    const up = await a.change("promote", { conversation: id, user: ben.username });
    assert.deepEqual(up.how.members, [person(ada, "admin", 3), person(ben, "admin", 1)]); await a2.hears(); assert.equal((await b.hears()).how.role, "admin");
    const gone = await a.change("remove", { conversation: id, user: ada.username });
    assert.deepEqual([gone.how.role, gone.how.members, gone.how.last], ["left", [], 6]); assert.deepEqual(lines([gone.event], ada), ["7 left a"]);
    assert.equal((await a2.hears()).how.role, "left"); assert.deepEqual((await b.hears()).how.members, [person(ben, "admin", 1)]);
    // Whoever has left can still read their part, and does nothing else.
    await b.deliver(id, "alone"); await a.quiet(); await a2.quiet(1);
    a.say({ type: "send", client_id: "x", conversation: id, body: "me too" });
    assert.deepEqual(await a.json(), { type: "error", code: "no_such_conversation", client_id: "x" });
    assert.deepEqual(lines(await a.history(id), ada, ben), ["1 created a Trip to Róma", "2 added a b", "3 message b", "4 delete a #3", "5 renamed a Róma", "6 promoted a b", "7 left a"]);
    const list = (await openLive(ada.cookie)).list.find((c) => c.id === id);
    assert.deepEqual([list.role, list.last, list.newest.n, list.members, list.name], ["left", 7, 3, [], "Róma"]);
    for (const c of [a, a2, b]) c.sock.destroy();
  },
  async "a stranger is asked first, and sees nothing before saying yes"() {
    const ada = await signUp(), ben = await signUp(), cy = await signUp(), { id, all: [a, b] } = await group(ada, ben), c = await openLive(cy.cookie);
    await a.deliver(id, "a secret"); await b.json();
    const asked = await a.change("add", { conversation: id, user: cy.username });
    assert.deepEqual([asked.n, asked.event, asked.how.invited], [0, undefined, [cy.username]]);
    const invitation = { type: "conversation", id, kind: "group", name: "Trip", role: "invited", first: 0, last: 0, read: 0, hides: 0, members: [], invited_by: ada.username, size: 2 };
    assert.deepEqual(await c.json(), invitation);
    // It is in the list as well, and only admins see who is asked.
    const again = await openLive(cy.cookie); assert.deepEqual(again.list, [invitation]); again.sock.destroy();
    const his = await openLive(ben.cookie); assert.equal(his.list.find((x) => x.id === id).invited, undefined); his.sock.destroy();
    await b.quiet();
    for (const ask of [{ type: "history" }, { type: "send", client_id: "x", body: "hi" }, { type: "read", up_to: 1 }, { type: "typing" }, { type: "hide", n: 1 }]) c.say({ ...ask, conversation: id });
    // Typing is never answered.
    for (let i = 0; i < 4; i++) assert.match((await c.json()).code, /^no_such_(conversation|message)$/);
    await c.quiet(); await a.quiet(1);
    c.say({ type: "answer", conversation: id, accept: true });
    const joined = await c.hears();
    assert.deepEqual([joined.how.role, joined.how.first, joined.how.members.length, joined.event.kind], ["member", 4, 3, "joined"]);
    for (const x of [a, b]) assert.deepEqual(lines([(await x.hears()).event], ada, ben, cy), ["4 joined c"]);
    assert.deepEqual(lines(await c.history(id), ada, ben, cy), ["4 joined c"]);
    // Nobody learns by it that someone they never wrote to is online.
    for (const x of [a, b, c]) await x.quiet(50);
    await a.deliver(id, "welcome"); for (const x of [b, c]) assert.equal((await x.json()).event.body, "welcome");
    for (const x of [a, b, c]) x.sock.destroy();
  },
  async "who left is asked, who declined isn't asked again"() {
    const ada = await signUp(), ben = await signUp(), { id, all: [a, b] } = await group(ada, ben);
    await b.change("remove", { conversation: id, user: ben.username }); await a.hears();
    const add = () => a.change("add", { conversation: id, user: ben.username });
    assert.equal((await add()).n, 0);
    const how = await b.json(); assert.deepEqual([how.role, how.invited_by, how.size, how.first, how.last], ["invited", ada.username, 1, 2, 3]);
    // While they think about it they can still read what they had.
    assert.deepEqual(lines(await b.history(id), ada, ben), ["2 added a b", "3 left b"]);
    b.say({ type: "answer", conversation: id, accept: false });
    assert.equal((await b.json()).role, "left"); assert.equal((await a.json()).invited, undefined);
    assert.equal(await add(), "declined");
    b.say({ type: "answer", conversation: id, accept: true }); assert.deepEqual(await b.json(), { type: "error", code: "no_such_conversation" });
    // A stranger who is no longer asked forgets the group.
    const cy = await signUp(), c = await openLive(cy.cookie);
    await a.change("add", { conversation: id, user: cy.username }); assert.equal((await c.json()).role, "invited");
    const back = await a.change("remove", { conversation: id, user: cy.username });
    assert.deepEqual([back.n, back.how.invited, (await c.json()).role], [0, undefined, "none"]);
    for (const x of [a, b, c]) x.sock.destroy();
  },
  async "only admins change a group"() {
    const ada = await signUp(), ben = await signUp(), cy = await signUp(), { id, all: [a, b, c] } = await group(ada, ben, cy), dan = await signUp();
    const d = await openLive(dan.cookie);
    for (const [type, ask] of [["add", { user: dan.username }], ["remove", { user: cy.username }], ["promote", { user: ben.username }], ["rename", { name: "Mine" }]]) {
      assert.equal(await b.change(type, { conversation: id, ...ask }), "not_allowed", type);
      assert.equal(await d.change(type, { conversation: id, ...ask }), "no_such_conversation", type);
    }
    await c.deliver(id, "mine"); for (const x of [a, b]) await x.json();
    b.say({ type: "delete", client_id: "d", conversation: id, n: 4 }); assert.equal((await b.json()).code, "not_allowed");
    // A conversation of two has nothing to change, for either of them.
    const pair = (await openLive(ada.cookie)).list.find((x) => x.kind === "pair").id;
    for (const [type, ask] of [["add", { user: dan.username }], ["remove", { user: ada.username }], ["promote", { user: ada.username }], ["rename", { name: "Us" }]]) assert.equal(await a.change(type, { conversation: pair, ...ask }), "not_allowed", type);
    assert.equal(await a.change("add", { conversation: id, user: newName() }), "no_such_user");
    assert.equal(await a.change("add", { conversation: id, user: ben.username }), "already_member");
    assert.equal(await a.change("remove", { conversation: id, user: dan.username }), "no_such_user");
    assert.equal(await a.change("rename", { conversation: id, name: " x" }), "bad_name");
    await b.quiet(); await c.quiet(1);
    for (const x of [a, b, c, d]) x.sock.destroy();
  },
  async "someone removed while sending"() {
    const ada = await signUp(), ben = await signUp(), others = [];
    for (let i = 0; i < 10; i++) { others.push(await signUp()); await befriend(ada, others[i]); }
    const { id, all: [a, b] } = await group(ada, ben);
    const send = (client_id) => frame(TEXT, JSON.stringify({ type: "send", client_id, conversation: id, body: client_id })), go = (client_id) => frame(TEXT, JSON.stringify({ type: "remove", client_id, conversation: id, user: ben.username }));
    // Both in one packet, so that the server deals with them together.
    b.send(send("before"), go("out"));
    assert.equal((await b.acked("before")).n, 3); assert.equal((await b.hears()).event.n, 4); assert.equal((await b.acked("out")).n, 4);
    assert.equal((await a.json()).event.body, "before"); await a.hears();
    await a.change("add", { conversation: id, user: ben.username }); await b.json();
    b.say({ type: "answer", conversation: id, accept: true }); await b.hears(); await a.hears();
    b.send(go("out2"), send("after"));
    assert.equal((await b.hears()).event.n, 6); await b.acked("out2"); assert.deepEqual(await b.json(), { type: "error", code: "no_such_conversation", client_id: "after" });
    await a.hears();
    // From two sides at once: whichever comes first, everyone agrees on it.
    for (const [round, cy] of others.entries()) {
      const c = await openLive(cy.cookie); assert.deepEqual(await a.json(), presence(cy, true));
      await a.change("add", { conversation: id, user: cy.username }); await c.hears();
      a.say({ type: "remove", client_id: `r${round}`, conversation: id, user: cy.username });
      c.say({ type: "send", client_id: "race", conversation: id, body: "race" });
      const got = [await c.json(), await c.json(), await c.json()], stored = got.find((m) => m.client_id === "race").type === "ack";
      for (let i = 0; i < (stored ? 4 : 3); i++) await a.json();
      assert.deepEqual((await a.history(id, { limit: 2 })).map((e) => e.kind), [stored ? "message" : "added", "removed"]);
      await leave(c); assert.deepEqual(await a.json(), presence(cy, false));
    }
    for (const x of [a, b]) x.sock.destroy();
  },
  async "two admins at the same moment"() {
    for (let round = 0; round < 5; round++) {
      const ada = await signUp(), ben = await signUp(), { id, all: [a, b] } = await group(ada, ben);
      await a.change("promote", { conversation: id, user: ben.username }); await b.hears();
      a.say({ type: "remove", client_id: "x", conversation: id, user: ben.username }); b.say({ type: "remove", client_id: "x", conversation: id, user: ada.username });
      const ends = [];
      for (const c of [a, b]) { let m; do m = await c.json(); while (m.type !== "ack" && m.type !== "error"); ends.push(m.code ?? m.n); }
      assert.deepEqual(ends.sort(), [4, "no_such_conversation"]);
      for (const c of [a, b]) c.sock.destroy();
    }
  },
  async "the last admin leaves"() {
    const ada = await signUp(), ben = await signUp(), cy = await signUp(), { id, all: [a, b, c] } = await group(ada, ben, cy);
    await a.change("remove", { conversation: id, user: ada.username });
    // Whoever has been there longest follows.
    const his = await b.hears(); assert.deepEqual([his.how.role, lines([his.event], ada, ben, cy)], ["admin", ["4 left a b"]]);
    assert.equal((await c.hears()).how.role, "member");
    await b.change("remove", { conversation: id, user: ben.username }); assert.equal((await c.hears()).how.role, "admin");
    const last = await c.change("remove", { conversation: id, user: cy.username });
    assert.deepEqual([last.how.role, lines([last.event], ada, ben, cy)], ["left", ["6 left c"]]);
    for (const x of [a, b, c]) x.sock.destroy();
  },
  async "a deleted account leaves its groups"() {
    const ada = await signUp(), ben = await signUp(), cy = await signUp(), { id, all: [a, b, c] } = await group(ada, ben, cy), dan = await signUp();
    assert.equal((await a.change("add", { conversation: id, user: dan.username })).n, 0);
    await removeAccount(dan);
    assert.equal((await a.json()).invited, undefined); await b.quiet();
    await a.deliver(id, "bye"); for (const x of [b, c]) await x.json();
    await removeAccount(ada);
    for (const x of [b, c]) assert.deepEqual(await x.json(), presence(ada, false));
    const his = await b.hears();
    assert.equal(his.how.role, "admin"); assert.deepEqual([his.event.kind, his.event.user], ["left", ben.username]); assert.notEqual(his.event.by, ada.username);
    assert.deepEqual(his.how.members.map((m) => m.user), [ben.username, cy.username]);
    assert.equal((await c.hears()).event.n, 5);
    // Their messages stay, without their name.
    const events = await b.history(id); assert.equal(events.find((e) => e.kind === "message").body, "bye"); assert.ok(!JSON.stringify(events).includes(ada.username));
    await b.deliver(id, "on we go"); assert.equal((await c.json()).event.n, 6);
    for (const x of [b, c]) x.sock.destroy();
  },
  async "an invitation ends with its group"() {
    // The only one in it leaves, or deletes their account. Nothing is left to join.
    for (const end of [(a, id, ada) => a.change("remove", { conversation: id, user: ada.username }), (a, id, ada) => removeAccount(ada)]) {
      const ada = await signUp(), ben = await signUp(), a = await openLive(ada.cookie), b = await openLive(ben.cookie), { id } = await a.change("create", { name: "Short" });
      await a.change("add", { conversation: id, user: ben.username });
      assert.equal((await b.json()).role, "invited");
      await end(a, id, ada);
      const gone = await b.json(); assert.deepEqual([gone.type, gone.id, gone.role, gone.name], ["conversation", id, "none", ""]);
      b.say({ type: "answer", conversation: id, accept: true }); assert.equal((await b.json()).code, "no_such_conversation");
      for (const x of [a, b]) x.sock.destroy();
    }
  },
  async "numbers at the edge of what fits"() {
    const ada = await signUp(), a = await openLive(ada.cookie), { conversation } = await a.deliver(ada.username, "a note");
    const most = "9223372036854775807", edges = [most, "9223372036854775806", "-9223372036854775808", "-1", "0", "9007199254740991", "9223372036854775808", "1e30"];
    for (const n of edges) for (const id of [conversation, n]) for (const ask of [
      `"type":"sync","after":${n}`, `"type":"history","conversation":${id},"after":${n}`, `"type":"history","conversation":${id},"before":${n}`, `"type":"history","conversation":${id},"limit":${n}`,
      `"type":"read","conversation":${id},"up_to":${n}`, `"type":"hide","conversation":${id},"n":${n}`, `"type":"answer","conversation":${id},"accept":true`,
      `"type":"edit","client_id":"e","conversation":${id},"n":${n},"body":"x"`, `"type":"delete","client_id":"d","conversation":${id},"n":${n}`,
      `"type":"send","client_id":"s","conversation":${id},"body":"x","quote":{"n":${n},"from":0,"to":${n}}}`.slice(0, -1), ...(id === n ? [`"type":"send","client_id":"t","conversation":${n},"body":"x"`] : []),
    ]) {
      a.send(frame(TEXT, `{${ask}}`));
      let m; do m = await a.json(); while (m.type === "conversation");
      assert.ok(["error", "history", "sync_done"].includes(m.type) || (m.type === "read" && n === "0"), `${ask}: ${JSON.stringify(m)}`);
      assert.notEqual(m.code, "try_again", ask);
    }
    a.sock.destroy();
  },
  async "the 51st person"() {
    const ada = await signUp(), a = await openLive(ada.cookie), { id } = await a.change("create", { name: "Many" }), names = Array.from({ length: 50 }, newName);
    const done = await Promise.all(names.map((n) => register(n))); for (const r of done) assert.equal(r.status, 201);
    // Those who are asked count too, or more could say yes than fit in.
    for (const n of names.slice(0, 49)) assert.equal((await a.change("add", { conversation: id, user: n })).n, 0);
    assert.equal(await a.change("add", { conversation: id, user: names[49] }), "group_full");
    await a.change("remove", { conversation: id, user: names[0] });
    assert.equal((await a.change("add", { conversation: id, user: names[49] })).how.invited.length, 49);
    a.sock.destroy();
  },
  async "someone who comes back sees both their times and not what was between"() {
    const ada = await signUp(), ben = await signUp(), { id, all: [a, b] } = await group(ada, ben);
    await a.deliver(id, "one"); await b.json();
    await a.change("remove", { conversation: id, user: ben.username }); await b.hears();
    await a.deliver(id, "about ben"); await a.change("rename", { conversation: id, name: "Without Ben" }); await b.quiet();
    const away = await openLive(ben.cookie), then = away.list.find((c) => c.id === id); assert.deepEqual([then.name, then.role, then.last], ["Trip", "left", 4]); away.sock.destroy();
    await a.change("add", { conversation: id, user: ben.username });
    const back = await b.hears(); assert.deepEqual([back.how.first, back.how.last, back.how.name], [2, 6, "Without Ben"]);
    await a.deliver(id, "two"); await b.json();
    const later = await b.history(id); assert.deepEqual(lines(later, ada, ben), ["7 added a b", "8 message a two"]);
    const earlier = ["2 added a b", "3 message a one", "4 removed a b"];
    assert.deepEqual(lines(await b.history(id, { before: 7 }), ada, ben), earlier); assert.deepEqual(lines(await b.history(id, { before: 6 }), ada, ben), earlier);
    assert.deepEqual(lines(await b.history(id, { after: 4 }), ada, ben), ["7 added a b", "8 message a two"]);
    b.say({ type: "send", client_id: "q", conversation: id, body: "what?", quote: { n: 5, from: 0, to: 0 } }); assert.equal((await b.json()).code, "no_such_message");
    for (const x of [a, b]) x.sock.destroy();
  },
  async "an edit doesn't show a newcomer what was before them"() {
    const ada = await signUp(), ben = await signUp(), cy = await signUp();
    await befriend(ada, cy);
    const { id, all: [a, b] } = await group(ada, ben), c = await openLive(cy.cookie); assert.deepEqual(await a.json(), presence(cy, true));
    await a.deliver(id, "before cy"); await b.json();
    a.say({ type: "read", conversation: id, up_to: 3 }); await a.json(); await b.json();
    await a.change("add", { conversation: id, user: cy.username }); await b.hears();
    // Nor how far the others had read by then.
    assert.deepEqual((await c.hears()).how.members.map((m) => m.read), [0, 0, 3]);
    a.say({ type: "edit", client_id: "e", conversation: id, n: 3, body: "still before cy" }); await a.acked("e");
    assert.equal((await b.json()).event.body, "still before cy");
    assert.deepEqual(lines([(await c.json()).event], ada, ben, cy), ["5 edit a #3"]);
    assert.deepEqual(lines(await c.history(id), ada, ben, cy), ["4 added a c", "5 edit a #3"]);
    a.say({ type: "delete", client_id: "d", conversation: id, n: 3 }); await a.acked("d");
    assert.deepEqual(lines([(await c.json()).event], ada, ben, cy), ["6 delete a #3"]);
    const his = await openLive(cy.cookie), stands = his.list.find((x) => x.id === id); assert.ok(!JSON.stringify(stands).includes("before cy"));
    for (const x of [a, b, c, his]) x.sock.destroy();
  },
  async "what is stored between two pages of the list arrives"() {
    const ada = await signUp(), others = [];
    for (let i = 0; i < 120; i++) others.push(newName());
    await Promise.all(others.map((name) => register(name)));
    const w = await open("", ada.cookie);
    for (const [i, name] of others.entries()) w.say({ type: "send", client_id: `x${i}`, to: name, body: "hi" });
    for (const [i] of others.entries()) await w.acked(`x${i}`);
    const c = await open("", ada.cookie), first = await c.sync();
    assert.ok(first.more); assert.equal(first.list.length, 100);
    // One in a conversation that isn't listed yet, and one that begins now.
    const old = await w.deliver(others[0], "again"), begun = await w.deliver(ada.username, "a note");
    assert.deepEqual(numbered(await c.json()), numbered(old)); assert.equal((await c.begins()).id, begun.conversation); assert.deepEqual(numbered(await c.json()), numbered(begun));
    const rest = await c.sync(first.last);
    assert.equal(rest.more, false); assert.equal(rest.list.length, 20);
    assert.equal(rest.list.find((x) => x.id === old.conversation).last, 2);
    assert.equal(new Set([...first.list, ...rest.list].map((x) => x.id)).size, 120);
    w.sock.destroy(); c.sock.destroy();
  },
  async "ids tell nothing"() {
    const ada = await signUp(), a = await open("", ada.cookie), ids = [];
    for (let i = 0; i < 5; i++) { const { conversation, n } = await a.deliver((await signUp()).username, "hi"); assert.equal(n, 1); ids.push(conversation); }
    assert.ok(ids.every((id) => Number.isSafeInteger(id) && id > 0));
    const gaps = ids.slice(1).map((id, i) => Math.abs(id - ids[i]));
    assert.ok(Math.min(...gaps) > 1e6, `${ids}`);
    a.sock.destroy();
  },
  async "an old client is told to update"() {
    const { cookie } = await signUp();
    for (const query of ["", "?protocol=1", "?protocol=", "?protocol=3"]) {
      const c = new Raw(); c.send(request({ Cookie: cookie }, url.pathname + query));
      assert.match(await c.head(), /^HTTP\/1\.1 426 /); assert.match(c.buf.toString(), /"update_needed"/);
      c.sock.destroy();
    }
    assert.equal((await (await me(cookie)).json()).protocol, 2);
  },
  async "nobody hears or reads anything of a conversation they aren't in"() {
    const { ada, ben, id } = await friends(), cy = await signUp();
    const a = await openLive(ada.cookie), b = await openLive(ben.cookie), c = await openLive(cy.cookie);
    assert.deepEqual(await a.json(), presence(ben, true));
    assert.deepEqual(c.list, []);
    for (const conversation of [id, id + 1]) {
      const error = { type: "error", code: "no_such_conversation" };
      c.say({ type: "history", conversation }); assert.deepEqual(await c.json(), error);
      c.say({ type: "send", client_id: "in", conversation, body: "let me in" }); assert.deepEqual(await c.json(), { ...error, client_id: "in" });
      c.say({ type: "read", conversation, up_to: 1 }); assert.deepEqual(await c.json(), { type: "error", code: "no_such_message" });
      c.say({ type: "typing", conversation });
    }
    await a.deliver(id, "just us");
    assert.equal((await b.json()).event.body, "just us");
    await Promise.all([a, b, c].map((x) => x.quiet()));
    for (const x of [a, b, c]) x.sock.destroy();
  },
  async "someone is online from their first device's sync until their last one closes"() {
    const { ada, ben } = await friends();
    const a = await openLive(ada.cookie);
    assert.deepEqual(person(a, ben), here(false));
    const phone = await open("", ben.cookie);
    await a.quiet();
    phone.list = (await phone.sync()).list;
    assert.deepEqual(person(phone, ada), here(true));
    assert.deepEqual(await a.json(), presence(ben, true));
    const laptop = await openLive(ben.cookie);
    await leave(phone);
    const a2 = await openLive(ada.cookie);
    assert.deepEqual(person(a2, ben), here(true));
    await a.quiet();
    laptop.sock.destroy(); // Without saying goodbye.
    for (const c of [a, a2]) { assert.deepEqual(await c.json(), presence(ben, false)); c.sock.destroy(); }
  },
  async "read positions reach the writer and the reader's other devices, and are kept"() {
    const { ada, ben, id } = await friends();
    const a = await openLive(ada.cookie), b1 = await openLive(ben.cookie), b2 = await openLive(ben.cookie);
    assert.deepEqual(await a.json(), presence(ben, true));
    assert.equal((await a.deliver(id, "news")).n, 3);
    for (const c of [b1, b2]) await c.json();
    b1.say({ type: "read", conversation: id, up_to: 3 });
    for (const c of [a, b1, b2]) assert.deepEqual(await c.json(), read(id, ben, 3));
    // It never moves back, and only the one who asks hears that it didn't move.
    b1.say({ type: "read", conversation: id, up_to: 1 });
    assert.deepEqual(await b1.json(), read(id, ben, 3));
    for (const up_to of [0, -1, 4, 1e15]) {
      b1.say({ type: "read", conversation: id, up_to });
      assert.deepEqual(await b1.json(), { type: "error", code: "no_such_message" });
    }
    await Promise.all([a, b2].map((c) => c.quiet()));
    const a2 = await openLive(ada.cookie), b3 = await openLive(ben.cookie);
    assert.deepEqual(person(a2, ben), { read: 3, online: true });
    assert.equal(a2.list[0].unread, 1);
    assert.deepEqual(person(b3, ben), { read: 3 });
    assert.deepEqual([b3.list[0].read, b3.list[0].unread], [3, 0]);
    for (const c of [a, a2, b1, b2, b3]) c.sock.destroy();
  },
  async "typing reaches every device of the other person, and is never answered"() {
    const { ada, ben, id } = await friends();
    const a1 = await openLive(ada.cookie), a2 = await openLive(ada.cookie);
    const b1 = await openLive(ben.cookie), b2 = await openLive(ben.cookie), late = await open("", ben.cookie);
    for (const c of [a1, a2]) assert.deepEqual(await c.json(), presence(ben, true));
    a1.say({ type: "typing", conversation: id });
    for (const c of [b1, b2]) assert.deepEqual(await c.json(), { type: "typing", conversation: id, by: ada.username });
    for (const conversation of [0, -1, id + 1]) a1.say({ type: "typing", conversation });
    await Promise.all([a1, a2, b1, b2, late].map((c) => c.quiet()));
    for (const c of [a1, a2, b1, b2, late]) c.sock.destroy();
  },
  async "a stranger learns nothing until they get an answer"() {
    const ada = await signUp(), ben = await signUp();
    const a = await openLive(ada.cookie), b1 = await openLive(ben.cookie), b2 = await openLive(ben.cookie);
    const { conversation: id } = await a.deliver(ben.username, "are you there?");
    for (const c of [b1, b2]) { await c.begins(); assert.equal((await c.json()).event.n, 1); }
    a.say({ type: "typing", conversation: id }); b1.say({ type: "typing", conversation: id });
    b1.say({ type: "read", conversation: id, up_to: 1 });
    for (const c of [b1, b2]) assert.deepEqual(await c.json(), read(id, ben, 1));
    await leave(b2);
    const a2 = await openLive(ada.cookie), b3 = await openLive(ben.cookie);
    assert.deepEqual(person(a2, ben), here()); assert.deepEqual(person(b3, ada), here());
    assert.deepEqual(person(b3, ben), { read: 1 });
    await leave(a2); await leave(b3);
    await Promise.all([a, b1].map((c) => c.quiet()));
    await b1.deliver(id, "I am now");
    assert.equal((await a.json()).event.body, "I am now");
    assert.deepEqual([await a.json(), await a.json()], [presence(ben, true), read(id, ben, 1)]);
    assert.deepEqual(await b1.json(), presence(ada, true));
    a.sock.destroy(); b1.sock.destroy();
  },
  async "a stranger may write five messages, and more after an answer"() {
    const ada = await signUp(), ben = await signUp(), cy = await signUp();
    const a = await openLive(ada.cookie), b = await openLive(ben.cookie);
    let id;
    for (let i = 0; i < 5; i++) id = (await a.deliver(ben.username, `n${i}`, `n${i}`)).conversation;
    // Naming the conversation is no way around it.
    for (const where of [{ to: ben.username }, { conversation: id }]) {
      a.say({ type: "send", client_id: "n5", ...where, body: "n5" });
      assert.deepEqual(await a.json(), { type: "error", code: "no_reply_yet", client_id: "n5" });
    }
    assert.equal((await a.deliver(ben.username, "n0", "n0")).n, 1, "a resend of a stored message still gets its ack");
    await a.deliver(cy.username, "hello");
    for (let i = 0; i < 7; i++) await a.deliver(ada.username, "a note to myself");
    await b.begins();
    for (let i = 0; i < 5; i++) assert.equal((await b.json()).event.body, `n${i}`);
    await b.quiet();
    await b.deliver(ada.username, "yes?");
    assert.equal((await a.json()).event.body, "yes?"); assert.deepEqual(await a.json(), presence(ben, true));
    for (let i = 5; i < 20; i++) await a.deliver(ben.username, `n${i}`, `n${i}`);
    a.sock.destroy(); b.sock.destroy();
  },
  async "an edited message has its newest text for everyone, also for who was away"() {
    const { ada, ben, id } = await friends();
    const a1 = await openLive(ada.cookie), a2 = await openLive(ada.cookie), b = await openLive(ben.cookie);
    for (const c of [a1, a2]) assert.deepEqual(await c.json(), presence(ben, true));
    a1.say({ type: "edit", client_id: "e1", conversation: id, n: 1, body: "hello" });
    const { n, created_at } = await a1.acked("e1");
    assert.equal(n, 3);
    const edit = { n: 3, kind: "edit", by: ada.username, at: created_at, body: "hello", target: 1 };
    for (const c of [a2, b]) assert.deepEqual(await c.json(), { type: "event", conversation: id, event: edit });
    a1.say({ type: "edit", client_id: "e2", conversation: id, n: 1, body: "hello Ben" });
    const second = await a1.acked("e2");
    const late = await openLive(ben.cookie), [first, , old, last] = await late.history(id);
    assert.deepEqual([first.body, first.edited, first.edited_at], ["hello Ben", 4, second.created_at]);
    assert.deepEqual([old.kind, old.body, last.body], ["edit", undefined, "hello Ben"]);
    for (const c of [a1, a2, b, late]) c.sock.destroy();
  },
  async "deleting takes the text from everyone, and hiding only from me"() {
    const { ada, ben, id } = await friends();
    const a = await openLive(ada.cookie), b1 = await openLive(ben.cookie), b2 = await openLive(ben.cookie);
    assert.deepEqual(await a.json(), presence(ben, true));
    a.say({ type: "delete", client_id: "d1", conversation: id, n: 1 });
    const { n, created_at } = await a.acked("d1");
    for (const c of [b1, b2]) assert.deepEqual(await c.json(), { type: "event", conversation: id, event: { n, kind: "delete", by: ada.username, at: created_at, target: 1 } });
    b1.say({ type: "hide", conversation: id, n: 1 });
    for (const c of [b1, b2]) assert.deepEqual(await c.json(), { type: "hidden", conversation: id, n: 1 });
    b2.say({ type: "hide", conversation: id, n: 1 });
    assert.deepEqual(await b2.json(), { type: "hidden", conversation: id, n: 1 });
    await a.deliver(id, "only for a moment");
    for (const c of [b1, b2]) await c.json();
    b1.say({ type: "hide", conversation: id, n: 4 });
    for (const c of [b1, b2]) assert.equal((await c.json()).type, "hidden");
    await Promise.all([a, b1, b2].map((c) => c.quiet()));
    const short = (events) => events.map(({ n, body, deleted, hidden }) => [n, body, deleted, hidden]);
    assert.deepEqual(short(await a.history(id)), [[1, undefined, "author", undefined], [2, "hello", undefined, undefined], [3, undefined, undefined, undefined], [4, "only for a moment", undefined, undefined]]);
    assert.deepEqual(short(await b1.history(id)), [[1, undefined, "author", true], [2, "hello", undefined, undefined], [3, undefined, undefined, undefined], [4, undefined, undefined, true]]);
    const b3 = await openLive(ben.cookie);
    assert.deepEqual([b3.list[0].hides, b3.list[0].newest.n], [2, 2]);
    for (const c of [a, b1, b2, b3]) c.sock.destroy();
  },
  async "nobody changes what someone else wrote"() {
    const { ada, ben, id } = await friends(), cy = await signUp();
    const a = await open("", ada.cookie), b = await open("", ben.cookie), c = await open("", cy.cookie);
    const refusedWith = async (x, message, code) => { x.say({ client_id: "no", conversation: id, ...message }); assert.deepEqual(await x.json(), { type: "error", code, ...(message.type !== "hide" && { client_id: "no" }) }); };
    await refusedWith(b, { type: "edit", n: 1, body: "I owe you 100" }, "not_allowed");
    await refusedWith(b, { type: "delete", n: 1 }, "not_allowed");
    for (const message of [{ type: "edit", body: "x" }, { type: "delete" }, { type: "hide" }]) {
      for (const n of [0, 3, -1, 1e15]) await refusedWith(a, { ...message, n }, "no_such_message");
      await refusedWith(c, { ...message, n: 1 }, "no_such_conversation");
    }
    assert.deepEqual((await a.history(id)).map((e) => e.body), ["hi", "hello"]);
    for (const x of [a, b, c]) x.sock.destroy();
  },
  async "a resend of an edit changes nothing"() {
    const { ada, id } = await friends(), a = await open("", ada.cookie);
    for (const body of ["one", "two"]) { a.say({ type: "edit", client_id: body, conversation: id, n: 1, body }); await a.acked(body); }
    a.say({ type: "edit", client_id: "one", conversation: id, n: 1, body: "one" });
    assert.equal((await a.acked("one")).n, 3);
    a.say({ type: "delete", client_id: "gone", conversation: id, n: 1 });
    const { n } = await a.acked("gone");
    for (const client_id of ["gone", "again"]) { a.say({ type: "delete", client_id, conversation: id, n: 1 }); assert.equal((await a.acked(client_id)).n, n); }
    assert.equal((await a.history(id)).length, 5);
    a.sock.destroy();
  },
  async "a stranger's edits count as messages"() {
    const ada = await signUp(), ben = await signUp(), a = await open("", ada.cookie);
    const { conversation, n } = await a.deliver(ben.username, "hi");
    for (let i = 0; i < 4; i++) { a.say({ type: "edit", client_id: `e${i}`, conversation, n, body: `hi ${i}` }); await a.acked(`e${i}`); }
    a.say({ type: "edit", client_id: "e4", conversation, n, body: "look at me" });
    assert.deepEqual(await a.json(), { type: "error", code: "no_reply_yet", client_id: "e4" });
    // Taking it back is always possible.
    a.say({ type: "delete", client_id: "d", conversation, n });
    await a.acked("d");
    a.sock.destroy();
  },
  async "a message can answer another one, or a part of it"() {
    const { ada, ben, id } = await friends(), a = await openLive(ada.cookie), b = await openLive(ben.cookie);
    assert.deepEqual(await a.json(), presence(ben, true));
    const quote = { n: 1, from: 0, to: 2 };
    b.say({ type: "send", client_id: "q", conversation: id, body: "hi yourself", quote });
    await b.acked("q");
    assert.deepEqual((await a.json()).event.quote, quote);
    assert.deepEqual((await a.history(id)).map((e) => e.quote), [undefined, undefined, quote]);
    for (const n of [0, 9]) { b.say({ type: "send", client_id: "r", conversation: id, body: "x", quote: { n, from: 0, to: 0 } }); assert.deepEqual(await b.json(), { type: "error", code: "no_such_message", client_id: "r" }); }
    a.sock.destroy(); b.sock.destroy();
  },
  async "mistakes are answered, and the connection goes on"() {
    const c = await open();
    const send = { type: "send", client_id: "e1", to: myself, body: "x" };
    const cases = [
      ["not json", "bad_message"], [{ type: "nope" }, "bad_message"], [{ type: "sync", after: -1 }, "bad_message"],
      [{ ...send, client_id: "" }, "bad_client_id"], [{ ...send, client_id: "x".repeat(65) }, "bad_client_id"],
      [{ ...send, body: "" }, "bad_body", "e1"], [{ ...send, body: "x".repeat(4097) }, "bad_body", "e1"],
      [{ ...send, conversation: 1 }, "bad_message"], [{ ...send, to: undefined }, "bad_message"],
      [{ ...send, quote: { n: 1, from: 3, to: 3 } }, "bad_message"], [{ type: "edit", client_id: "e1", conversation: 1, n: 1, body: "" }, "bad_body", "e1"],
      [{ type: "delete", client_id: "", conversation: 1, n: 1 }, "bad_client_id"], [{ type: "hide", conversation: 1 }, "bad_message"],
      [{ type: "typing" }, "bad_message"], [{ type: "read", conversation: 1 }, "bad_message"], [{ type: "history" }, "bad_message"],
      [{ type: "history", conversation: 1, before: 2, after: 1 }, "bad_message"], [{ type: "history", conversation: 1, limit: 101 }, "bad_message"],
      [{ type: "read", conversation: 1, up_to: 1e15 }, "no_such_message"], [{ type: "history", conversation: 1 }, "no_such_conversation"],
      [{ ...send, to: newName() }, "no_such_user", "e1"], [{ ...send, to: "not a name" }, "no_such_user", "e1"],
    ];
    for (const [message, code, client_id] of cases) {
      c.send(frame(TEXT, typeof message === "string" ? message : JSON.stringify(message)));
      assert.deepEqual(await c.json(), { type: "error", code, ...(client_id && { client_id }) });
    }
    c.say({ type: "ping" });
    assert.deepEqual(await c.json(), { type: "pong" });
    const two = frame(TEXT, JSON.stringify({ type: "sync", after: 1e15 }));
    c.send(two, two);
    const answers = [await c.json(), await c.json()].map((m) => m.code ?? m.type).sort();
    assert.deepEqual(answers, ["slow_down", "sync_done"]);
    c.sock.destroy();
  },
  async "logging out closes that session's connections, and no others"() {
    const { username, cookie } = await signUp();
    const other = cookieOf(await logIn(username));
    const mine = await Promise.all([openLive(cookie), openLive(cookie)]), kept = await openLive(other);
    assert.equal((await post("/logout", "", { Cookie: cookie })).status, 204);
    await Promise.all(mine.map((c) => { c.send(frame(CLOSE, Buffer.from([15, 161]))); return c.closed(4001); }));
    await kept.deliver(username, "still here");
    kept.sock.destroy();
  },
  async "whoever is logged in can ask whether someone has a name"() {
    const { username, cookie } = await signUp(), other = await signUp();
    const about = (name, headers = { Cookie: cookie }) => post("/person", { username: name }, headers);
    for (const name of [other.username, other.username.toUpperCase(), username]) {
      const r = await about(name);
      assert.equal(r.status, 200); assert.equal(r.headers.get("cache-control"), "no-store");
      assert.deepEqual(await r.json(), { username: name.toLowerCase() });
    }
    for (const name of [newName(), "not a name", "", "deleted-1"]) await refused(about(name), 404, "no_such_user");
    await refused(about(other.username, {}), 401, "not_logged_in");
    await refused(about(other.username, { Cookie: cookie, Origin: "https://evil.example" }), 403, "bad_origin");
    await refused(post("/person", {}, { Cookie: cookie }), 400, "bad_request");
    // An address of its own, so that the other tests keep theirs.
    const from = { Cookie: cookie, "X-Forwarded-For": "2001:db8:77::1" };
    const codes = [];
    for (let i = 0; i < 60; i++) codes.push((await about(other.username, from)).status);
    assert.ok(codes.includes(429), "names can be tried without a limit");
  },
  async "the list of sessions says where each one is, and any of them can be ended"() {
    const ada = await signUp(), ben = await signUp(), chrome = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";
    const list = async (cookie) => { const r = await fetch(`${base}/sessions`, { headers: { Cookie: cookie } }); assert.equal(r.status, 200); assert.equal(r.headers.get("cache-control"), "no-store"); return (await r.json()).sessions; };
    const other = cookieOf(await logIn(ada.username, PASSWORD, { "User-Agent": chrome, "X-Forwarded-For": "192.0.2.7" })), third = cookieOf(await logIn(ada.username));
    const all = await list(ada.cookie), chromes = all.find((s) => s.browser);
    assert.equal(all.length, 3); assert.deepEqual(all.map((s) => s.current).sort(), [false, false, true]);
    assert.deepEqual([chromes.browser, chromes.address, chromes.current], ["Chrome on Linux", "192.0.2.7", false]);
    assert.ok(Math.abs(Date.now() - chromes.last_used) < 60_000 && chromes.first_used <= chromes.last_used);
    assert.ok(all.every((s) => /^[0-9a-f]{16}$/.test(s.id)));
    await refused(fetch(`${base}/sessions`), 401, "not_logged_in");
    await refused(post("/sessions/end", {}, { Cookie: ada.cookie }), 400, "bad_request");
    for (const path of ["/sessions/end", "/sessions/end-others", "/delete"]) { await refused(post(path, {}), 401, "not_logged_in"); await refused(post(path, {}, { Origin: "https://evil.example", Cookie: ada.cookie }), 403, "bad_origin"); }
    const c = await openLive(other), kept = await openLive(third);
    // Someone else's list of sessions is not theirs to end.
    assert.equal((await post("/sessions/end", { id: chromes.id }, { Cookie: ben.cookie })).status, 204);
    assert.equal((await me(other)).status, 200);
    assert.equal((await post("/sessions/end", { id: chromes.id }, { Cookie: ada.cookie })).status, 204);
    await c.closed(4001);
    assert.equal((await me(other)).status, 401); assert.equal((await me(third)).status, 200);
    assert.equal((await post("/sessions/end-others", {}, { Cookie: ada.cookie })).status, 204);
    await kept.closed(4001);
    assert.deepEqual((await list(ada.cookie)).map((s) => s.current), [true]);
    assert.equal((await me(ben.cookie)).status, 200);
  },
  async "one person has 100 sessions at most, and one more ends the one unused for longest"() {
    const ada = await signUp(), first = await openLive(ada.cookie);
    const count = async (cookie) => (await (await fetch(`${base}/sessions`, { headers: { Cookie: cookie } })).json()).sessions.length;
    const enter = async (headers) => { const r = await logIn(ada.username, PASSWORD, headers); assert.equal(r.status, 200); return r; };
    // As many logins as the limits on guesses let through at once: from 25 new browsers, then from those again.
    const browsers = (await Promise.all(Array.from({ length: 25 }, () => enter()))).map(deviceOf);
    await Promise.all(Array.from({ length: 74 }, (_, i) => enter({ Cookie: browsers[i % 25] })));
    assert.equal(await count(ada.cookie), 100);
    const r = await enter();
    await first.closed(4001);
    assert.equal((await me(ada.cookie)).status, 401); assert.equal((await me(cookieOf(r))).status, 200);
    assert.equal(await count(cookieOf(r)), 100);
  },
  async "a message that is stored gets its ack again, also when its recipient has left meanwhile"() {
    const { ada, ben, id } = await friends(), a = await open("", ada.cookie), client_id = newId();
    const { n } = await a.deliver(ben.username, "are you there?", client_id);
    assert.equal((await post("/delete", { secret: secretOf(PASSWORD) }, { Cookie: ben.cookie })).status, 204);
    assert.equal((await a.deliver(ben.username, "are you there?", client_id)).n, n);
    for (const where of [{ to: ben.username }, { conversation: id }]) {
      a.say({ type: "send", client_id: newId(), ...where, body: "really?" });
      assert.equal((await a.json()).code, "no_such_user");
    }
    await leave(a);
  },
  async "a deleted account is gone, and what it wrote stays with the others, without its name"() {
    const { ada, ben, id } = await friends(), a = await openLive(ada.cookie), b = await openLive(ben.cookie);
    // Ben is now online for Ada, and the other way round.
    assert.deepEqual(await a.json(), presence(ben, true));
    await refused(post("/delete", { secret: secretOf("wrong horse") }, { Cookie: ada.cookie }), 401, "wrong_login");
    await refused(post("/delete", {}, { Cookie: ada.cookie }), 410, "bad_visit");
    const r = await post("/delete", { secret: secretOf(PASSWORD) }, { Cookie: ada.cookie });
    assert.equal(r.status, 204);
    assert.equal(r.headers.getSetCookie().filter((c) => /^(session|device)=;/.test(c) && c.includes("Max-Age=0")).length, 2);
    await a.closed(4001);
    assert.deepEqual(await b.json(), presence(ada, false));
    assert.equal((await me(ada.cookie)).status, 401);
    await refused(logIn(ada.username), 401, "wrong_login");
    await refused(register(ada.username), 409, "username_taken");
    await refused(post("/register/start", { username: ada.username }), 409, "username_taken");
    b.say({ type: "send", client_id: newId(), to: ada.username, body: "still there?" });
    assert.equal((await b.json()).code, "no_such_user");
    await leave(b);
    const again = await openLive(ben.cookie), events = await again.history(id), gone = events[0].by;
    assert.match(gone, /^deleted-[0-9]+$/); assert.equal(events.length, 2);
    assert.deepEqual(person(again, { username: gone }), here());
    assert.ok(!JSON.stringify([again.list, events]).includes(ada.username));
    again.say({ type: "send", client_id: newId(), to: gone, body: "still there?" });
    assert.equal((await again.json()).code, "no_such_user");
    // What they wrote can still be marked as read.
    again.say({ type: "read", conversation: id, up_to: 1 });
    assert.deepEqual(await again.json(), read(id, ben, 1));
    await leave(again);
  },
  async "protocol errors get the right close code"() {
    const cases = {
      "unmasked": [[frame(TEXT, "x", { mask: false })], 1002],
      "reserved bit": [[frame(TEXT, "x", { rsv: 64 })], 1002],
      "reserved opcode": [[frame(3, "x")], 1002],
      "stray continuation": [[frame(CONT, "x")], 1002],
      "interleaved message": [[frame(TEXT, "a", { fin: false }), frame(TEXT, "b")], 1002],
      "fragmented ping": [[frame(PING, "x", { fin: false })], 1002],
      "binary": [[frame(BINARY, "x")], 1003],
      "bad utf-8": [[frame(TEXT, Buffer.from([0xff]))], 1007],
      "bad utf-8 across fragments": [[frame(TEXT, Buffer.from([0xc3]), { fin: false }), frame(CONT, "x")], 1007],
      "oversized frame": [[frame(TEXT, "x".repeat(100_000))], 1009],
      "oversized message": [[frame(TEXT, "x".repeat(MAX), { fin: false }), frame(CONT, "x")], 1009],
      "peer close": [[frame(CLOSE, Buffer.from([3, 232]))], 1000],
    };
    await Promise.all(Object.entries(cases).map(async ([name, [frames, code]]) => {
      try { const c = await open(); c.send(...frames); await c.closed(code); }
      catch (e) { e.message = `${name}: ${e.message}`; throw e; }
    }));
  },
  async "a peer that never finishes closing is cut off"() {
    const c = new Raw(); c.sock.allowHalfOpen = true;
    c.send(request()); await c.head();
    c.send(frame(CLOSE, Buffer.from([3, 232])));
    assert.equal((await c.frame()).op, CLOSE);
    await new Promise((r) => setTimeout(r, 2600));
    // The server's socket is gone by now, so writing draws a reset.
    c.send("x"); await new Promise((r) => setTimeout(r, 50)); c.send("x");
    await c.until(() => (c.reset || c.sock.destroyed ? true : undefined));
  },
  async "a client that never reads is dropped, others carry on"() {
    const { ada, ben } = await friends();
    const slow = await openLive(ben.cookie), ok = await openLive(ben.cookie);
    // Enough senders that none goes past what one connection may send.
    const from = await Promise.all(Array.from({ length: 10 }, () => open("", ada.cookie)));
    slow.sock.pause();
    let sent = 0;
    // 10 MB in all: far more than the kernel's own buffers plus the server's limit.
    for (let round = 0; round < 100; round++) {
      const first = sent;
      for (; sent < first + 25; sent++) from[sent % 10].say({ type: "send", client_id: `s${sent}`, to: ben.username, body: "x".repeat(4096) });
      for (let i = first; i < sent; i++) { await from[i % 10].acked(`s${i}`); assert.equal((await ok.json()).type, "event"); }
    }
    slow.sock.resume();
    let received = 0;
    await assert.rejects(async () => { for (;;) { await slow.json(); received++; } }, /closed before a frame/);
    assert.ok(received < sent, "server kept buffering for a client that never reads");
    for (const c of [...from, ok]) c.sock.destroy();
  },
  async "a flood is slowed down, and nothing in it is lost"() {
    const { username, cookie } = await signUp();
    const a = await open("", cookie), start = Date.now();
    for (let i = 0; i < 560; i++) a.say({ type: "send", client_id: `f${i}`, to: username, body: "x" });
    for (let i = 0; i < 560; i++) await a.acked(`f${i}`);
    a.say({ type: "sync", after: 1e15 });
    assert.equal((await a.json()).type, "sync_done");
    assert.ok(Date.now() - start > 1500, "a flood was read at full speed");
    a.sock.destroy();
  },
  async "the pieces of a message count as much as whole ones"() {
    const c = await open(), n = note("in pieces"), start = Date.now();
    c.send(frame(TEXT, "", { fin: false }), ...Array.from({ length: 560 }, () => frame(CONT, "", { fin: false })));
    await new Promise((r) => setTimeout(r, 50));
    c.send(frame(CONT, n.text));
    await n.arrived(c);
    assert.ok(Date.now() - start > 1500, "a flood of pieces was read at full speed");
    c.sock.destroy();
  },
  async "one person can't connect again and again without end"() {
    const { cookie } = await signUp(), other = await signUp();
    const heads = [];
    for (let i = 0; i < 130; i++) { const c = new Raw(); c.send(request({ Cookie: cookie })); heads.push((await c.head()).slice(9, 12)); c.sock.destroy(); }
    assert.equal(heads[119], "101"); assert.equal(heads[129], "429");
    (await open("", other.cookie)).sock.destroy();
  },
  async "one person can't open connections without end"() {
    const { cookie } = await signUp();
    const mine = [];
    for (let i = 0; i < 20; i++) mine.push(await openLive(cookie));
    const extra = await open("", cookie);
    extra.send(frame(CLOSE, Buffer.from([3, 245])));
    await extra.closed(1013);
    await leave(mine.pop());
    mine.push(await openLive(cookie));
    for (const c of mine) c.sock.destroy();
  },
  async "garbage breaks nothing"() {
    const watcher = await signUp(), healthy = await openLive(watcher.cookie);
    const people = [];
    for (let i = 0; i < 10; i++) people.push((await signUp()).cookie);
    const shapes = [
      () => randomBytes(1 + Math.random() * 300),
      () => frame(Math.random() * 16, randomBytes(Math.random() * 200), { fin: Math.random() < 0.8 }),
      () => frame(TEXT, "[".repeat(16000)), () => frame(TEXT, '{"type":'.repeat(1500)),
      () => frame(TEXT, JSON.stringify({ type: ["send", "sync", "read", "typing", "history", "ping", "edit", "delete", "hide", "create", "add", "remove", "promote", "rename", "answer", null, 7][Math.trunc(Math.random() * 17)], client_id: "\0", user: [myself, "", "é", 7][Math.trunc(Math.random() * 4)], name: ["\ud800", " ", "x", null][Math.trunc(Math.random() * 4)], accept: [true, "yes"][Math.trunc(Math.random() * 2)], to: [myself, "", "é", {}][Math.trunc(Math.random() * 4)], conversation: [2 ** 53, -1, null, "1"][Math.trunc(Math.random() * 4)], body: "\ud800", n: [2 ** 63, 1, null][Math.trunc(Math.random() * 3)], quote: [{ n: 1, from: -1, to: 2 ** 63 }, 7][Math.trunc(Math.random() * 2)], after: [2 ** 63, -(2 ** 63), 1e400, 0.5, "0"][Math.trunc(Math.random() * 5)], up_to: [2 ** 63 - 1025, -1, 0][Math.trunc(Math.random() * 3)] })),
    ];
    for (let round = 0; round < 10; round++) {
      await Promise.all(Array.from({ length: 100 }, async (_, i) => {
        const c = await open("", people[i % 10]);
        for (let j = 0; j < 5; j++) c.send(shapes[Math.trunc(Math.random() * shapes.length)]());
        await new Promise((r) => setTimeout(r, 5));
        c.sock.destroy();
        const plain = new Raw();
        plain.send(Math.random() < 0.5 ? randomBytes(400) : `${["GET", "POST", "\0"][i % 3]} /${"%".repeat(i)} HTTP/1.${i % 4}\r\nContent-Length: ${["-1", "9".repeat(30), "5"][i % 3]}\r\nCookie: session=${"a".repeat(i * 50)}\r\n\r\nx`);
        await new Promise((r) => setTimeout(r, 5));
        plain.sock.destroy();
      }));
    }
    await healthy.deliver(watcher.username, "still here");
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    healthy.sock.destroy();
  },
  async "200 connections at once, each gets its own answers"() {
    const text = (id, i) => JSON.stringify({ type: "send", client_id: id, to: people[i % 10].username, body: id });
    const people = [];
    for (let i = 0; i < 10; i++) people.push(await signUp());
    const run = newId();
    await Promise.all(Array.from({ length: 200 }, async (_, i) => {
      const c = await open(frame(TEXT, text(`${run}:${i}`, i)), people[i % 10].cookie);
      await c.acked(`${run}:${i}`);
      for (let j = 0; j < 20; j++) { c.send(frame(TEXT, text(`${run}:${i}:${j}`, i))); await c.acked(`${run}:${i}:${j}`); }
      if (i % 2) c.sock.destroy(); else { c.send(frame(CLOSE)); await c.closed(1000); }
    }));
  },
};

/** These share nothing, and mostly wait for the server's round of emails, so they run all at once. */
const emailTests = {
  async "an address counts once it is confirmed, and then logs in without showing whose it is"() {
    const email = newAddress(), { username, cookie, password } = await begin(newName(), { email: email.toUpperCase() });
    assert.deepEqual(await (await fetch(`${base}/ways`)).json(), { email: true, logins: google ? ["google"] : [], signups: true });
    const settings = async (name) => (await post("/login/start", { username: name })).json();
    const before = await settings(email);
    assert.notEqual(before.salt, password.salt); assert.notEqual(before.salt, password.by_email.salt);
    await refused(logIn(email, `${PASSWORD} by email`), 401, "wrong_login");
    assert.deepEqual(await emailOf(cookie), { email: "", asked: email });
    const mail = await mailbox.next(email, "Confirm");
    assert.equal(mail.from, "chat@example.com"); assert.ok(mail.text.includes(`"${username}"`));
    const token = linkOf(mail, "confirm"), r = await post("/email/confirm", { token });
    assert.equal(r.status, 200); assert.deepEqual(await r.json(), { username });
    await refused(post("/email/confirm", { token }), 410, "bad_link");
    assert.deepEqual(await emailOf(cookie), { email, asked: "" });
    assert.deepEqual(await settings(email), { salt: password.by_email.salt, memory_kib: 65536, passes: 3 });
    const user = await (await logIn(email.toUpperCase(), `${PASSWORD} by email`)).json();
    assert.equal(user.username, username); assert.equal(user.sealed_key, password.by_email.sealed_key);
    await refused(logIn(email), 401, "wrong_login");
    assert.equal((await fetch(`${base}/email`)).status, 401);
  },
  async "nobody chats before their address is confirmed, however they log in"() {
    for (const email of [undefined, null, ""]) await refused(register(newName(), {}, { email }), 422, "email_required");
    await refused(register(newName(), {}, { email: "ada" }), 422, "bad_email");
    const { username, cookie, email, response } = await begin();
    const says = async (r) => (await (await r).json()).must_confirm;
    assert.equal((await response.json()).must_confirm, true);
    assert.equal(await says(me(cookie)), true);
    const again = await logIn(username);
    assert.equal(await says(again.clone()), true);
    const recovered = await post("/recover", { username, secret: secretOf(RECOVERY), password: newPassword(), recovery: newRecovery() });
    assert.equal(await says(recovered.clone()), true);
    const now = cookieOf(recovered);
    assert.equal(await knock(now), 403);
    // Others can write to them, and that waits.
    const ada = await signUp(), a = await openLive(ada.cookie);
    await a.deliver(username, "are you there?"); a.sock.destroy();
    // Recovering took the link back, so this one is new.
    assert.equal((await post("/email/again", {}, { Cookie: now })).status, 204);
    let token;
    for (;;) {
      token = linkOf(await mailbox.next(email, "Confirm"), "confirm");
      if ((await post("/email/confirm", { token })).status === 200) break;
    }
    assert.equal(await says(me(now)), false);
    assert.equal(await says(logIn(username)), false);
    const c = await open("", now);
    assert.equal((await c.sync()).list[0].newest.body, "are you there?"); c.sock.destroy();
  },
  async "a link to confirm can be sent again, twice an hour, and the earlier ones still work"() {
    const { cookie, email } = await begin(), Cookie = cookie;
    const first = linkOf(await mailbox.next(email, "Confirm"), "confirm");
    await refused(post("/email/again"), 401, "not_logged_in");
    for (let i = 0; i < 2; i++) {
      assert.equal((await post("/email/again", {}, { Cookie })).status, 204);
      await mailbox.next(email, "Confirm");
    }
    await refused(post("/email/again", {}, { Cookie }), 429, "too_many_emails");
    assert.equal((await post("/email/confirm", { token: first })).status, 200);
  },
  async "a mistyped address can be corrected before anything is confirmed"() {
    const { cookie, email } = await begin(), right = newAddress();
    const wrong = linkOf(await mailbox.next(email, "Confirm"), "confirm");
    assert.equal((await setEmail(cookie, right)).status, 204);
    assert.deepEqual(await emailOf(cookie), { email: "", asked: right });
    await refused(post("/email/confirm", { token: wrong }), 410, "bad_link");
    assert.equal((await post("/email/confirm", { token: linkOf(await mailbox.next(right, "Confirm"), "confirm") })).status, 200);
    assert.equal(await knock(cookie), 101);
    assert.ok(!mailbox.mails.some((m) => m.to === email && m.subject.includes("was changed")), "an address that was never confirmed was told");
  },
  async "changing an address needs the password, and the old address and the other sessions hear of it"() {
    const { cookie, email } = await signUp(), next = newAddress(), c = await openLive(cookie);
    await refused(post("/email", { secret: secretOf(PASSWORD), email: next }), 401, "not_logged_in");
    await refused(setEmail(cookie, next, { secret: secretOf("wrong horse") }), 401, "wrong_login");
    // Each of these is a guess at the password, too, and there are only five a minute.
    const other = await signUp();
    for (const bad of ["", "ada", "a@b", "a b@x.org", `a@x.org\r\nRCPT TO:<${next}>`]) await refused(setEmail(other.cookie, bad), 422, "bad_email");
    await refused(setEmail((await signUp()).cookie, next, { by_email: { ...byEmail(), salt: "" } }), 422, "bad_keys");
    // A client that knows no `by_email` may leave it out or send null.
    const links = [];
    for (const [to, by_email] of [[newAddress(), undefined], [next, null]]) {
      assert.equal((await setEmail(cookie, to, { by_email })).status, 204);
      links.push(linkOf(await mailbox.next(to, "Confirm"), "confirm"));
    }
    const [first, second] = links;
    assert.deepEqual(await emailOf(cookie), { email, asked: next });
    assert.equal(await knock(cookie), 101, "the old address stopped counting too early");
    await refused(post("/email/confirm", { token: first }), 410, "bad_link");
    assert.equal((await post("/email/confirm", { token: second })).status, 200);
    assert.deepEqual(await c.json(), { type: "account", changed: "email" }); c.sock.destroy();
    assert.deepEqual(await emailOf(cookie), { email: next, asked: "" });
    assert.match((await mailbox.next(email, "was changed")).text, /no longer belongs to your account/);
  },
  async "one person can't ask to confirm addresses without end"() {
    const { cookie } = await begin();
    for (let i = 0; i < 5; i++) assert.equal((await setEmail(cookie, newAddress())).status, 204);
    // Each is a guess at the password too, and those come back one in twelve seconds.
    await refused(setEmail(cookie, newAddress()), 429, "too_many_attempts");
    await new Promise((ok) => setTimeout(ok, 12_200));
    const r = await refused(setEmail(cookie, newAddress()), 429, "too_many_emails");
    assert.equal(r.headers.get("retry-after"), "3600");
  },
  async "someone else's address is not given away, and its owner is told"() {
    const ada = await signUp(), ben = await signUp();
    assert.equal((await setEmail(ben.cookie, ada.email)).status, 204);
    const mail = await mailbox.next(ada.email, "already in use");
    assert.ok(mail.text.includes(`"${ben.username}"`) && !mail.text.includes("/#"));
    // Both ask before either confirms: the first one wins.
    const both = newAddress(), cy = await begin(newName(), { email: both }), dan = await begin(newName(), { email: both });
    const tokens = [];
    for (const u of [cy, dan]) { const m = await mailbox.next(both, "Confirm"); tokens.push([u, m, linkOf(m, "confirm")]); }
    assert.equal((await post("/email/confirm", { token: tokens[0][2] })).status, 200);
    await refused(post("/email/confirm", { token: tokens[1][2] }), 409, "email_taken");
  },
  async "asking for a link always answers the same"() {
    const { username, email } = await signUp(), { username: without } = await begin();
    for (const path of ["/forgot", "/device"]) for (const name of [username, email, without, newName(), newAddress(), "", "not a name", "@"]) {
      const r = await post(path, { username: name });
      assert.equal(r.status, 204); assert.equal(r.headers.get("set-cookie"), null);
    }
  },
  async "a link by email gives a new password, once, and ends every session"() {
    const { username, cookie, email } = await signUp(), c = await open("", cookie);
    const token = await resetLink(email, email), other = await resetLink(username.toUpperCase(), email);
    const password = newPassword("new horse"), recovery = newRecovery("4567");
    const reset = (change = {}) => post("/reset", { token, key_version: 2, password, recovery, ...change });
    for (let i = 0; i < 2; i++) assert.deepEqual(await (await post("/reset/start", { token })).json(), { username, key_version: 1 });
    for (const key_version of [0, 3, -1]) await refused(reset({ key_version }), 422, "bad_keys");
    await refused(reset({ password: { ...password, salt: "" } }), 422, "bad_keys");
    await refused(reset({ token: hex(32) }), 410, "bad_link");
    // For another purpose.
    for (const path of ["/email/confirm", "/device/open"]) await refused(post(path, { token }), 410, "bad_link");
    assert.equal((await me(cookie)).status, 200, "a refused reset ended a session");
    const r = await reset();
    assert.equal(r.status, 200); assert.equal((await r.json()).username, username);
    await c.closed(4001);
    await refused(me(cookie), 401, "not_logged_in");
    assert.equal((await me(cookieOf(r))).status, 200);
    for (const t of [token, other]) await refused(post("/reset/start", { token: t }), 410, "bad_link");
    await refused(logIn(username), 401, "wrong_login");
    await refused(logIn(email, `${PASSWORD} by email`), 401, "wrong_login");
    const user = await (await logIn(username, "new horse")).json();
    assert.equal(user.key_version, 2); assert.equal(user.sealed_key, password.sealed_key);
    assert.equal((await logIn(email, "new horse by email")).status, 200);
    await refused(post("/recover/start", { username, secret: secretOf(RECOVERY) }), 401, "wrong_recovery");
    assert.match((await mailbox.next(email, "was changed")).text, /link sent to this address was used/);
  },
  async "a browser that still has the account key keeps it through a reset"() {
    const { username, email } = await signUp(), token = await resetLink(username, email);
    assert.equal((await post("/reset", { token, key_version: 1, password: newPassword("new horse"), recovery: newRecovery() })).status, 200);
    assert.equal((await (await logIn(username, "new horse")).json()).key_version, 1);
  },
  async "every change to a way in is told to the address and the other sessions, and takes back the links"() {
    const { username, cookie, email } = await signUp(), other = await openLive(cookieOf(await logIn(username)));
    const token = await resetLink(username, email), Cookie = cookie;
    assert.equal((await post("/recovery", { secret: secretOf(PASSWORD), recovery: newRecovery("4567") }, { Cookie })).status, 204);
    assert.deepEqual(await other.json(), { type: "account", changed: "recovery" });
    assert.match((await mailbox.next(email, "was changed")).text, /has a new recovery key/);
    assert.equal((await post("/password", { secret: secretOf(PASSWORD), password: newPassword("new horse") }, { Cookie })).status, 204);
    assert.match((await mailbox.next(email, "was changed")).text, /password of your account .* was changed/);
    await refused(post("/reset/start", { token }), 410, "bad_link");
    assert.equal((await post("/recover", { username, secret: secretOf("4567"), password: newPassword(), recovery: newRecovery() })).status, 200);
    assert.match((await mailbox.next(email, "was changed")).text, /recovery key of your account .* was used/);
    other.sock.destroy();
  },
  async "deleting an account frees its address, which gets one last email, and takes back the links"() {
    const user = await signUp(), token = await resetLink(user.username, user.email);
    assert.equal((await post("/delete", { secret: secretOf(PASSWORD) }, { Cookie: user.cookie })).status, 204);
    const last = await mailbox.next(user.email, "was deleted");
    assert.match(last.text, /can't be undone/); assert.ok(!last.text.includes(user.username) && !last.text.includes("deleted-"));
    await refused(post("/reset/start", { token }), 410, "bad_link");
    const next = await signUp(undefined, { email: user.email });
    assert.equal((await emailOf(next.cookie)).email, user.email);
  },
  async "an address that was just replaced hears that the account was deleted"() {
    const user = await signUp(), next = newAddress(), Cookie = user.cookie;
    assert.equal((await post("/email", { secret: secretOf(PASSWORD), email: next, by_email: byEmail() }, { Cookie })).status, 204);
    const token = linkOf(await mailbox.next(next, "Confirm"), "confirm");
    assert.equal((await post("/email/confirm", { token })).status, 200);
    assert.equal((await post("/delete", { secret: secretOf(PASSWORD) }, { Cookie })).status, 204);
    await mailbox.next(next, "was deleted");
    // Whether the first piece of news got away before the second depends on the moment.
    assert.match((await mailbox.next(user.email, "Blood chat account was")).text, /no longer belongs to your account|was deleted/);
  },
  async "an account that was never confirmed gives its name back when it is deleted, and its old browser counts for nothing"() {
    const user = await begin(), device = deviceOf(user.response);
    assert.equal((await post("/delete", { secret: secretOf(PASSWORD) }, { Cookie: user.cookie })).status, 204);
    const next = await signUp(user.username), from = { "X-Forwarded-For": somewhere() };
    for (let i = 0; i < 5; i++) await refused(logIn(next.username, "wrong horse", from), 401, "wrong_login");
    await refused(logIn(next.username, PASSWORD, { ...from, Cookie: device }), 429, "too_many_attempts");
  },
  async "an owner whom strangers locked out gets in with a link, and the link without the password gives nothing"() {
    const { username, email } = await signUp();
    await lockOut(username);
    await lockOut(email);
    const token = await deviceLink(email, email);
    const r = await post("/device/open", { token });
    assert.equal(r.status, 200); assert.deepEqual(await r.json(), { username });
    const cookies = r.headers.getSetCookie();
    assert.equal(cookies.length, 1, "more than the mark of a known browser was handed out");
    const device = cookies[0].split(";")[0];
    assert.match(device, /^device=/);
    await refused(me(device), 401, "not_logged_in");
    await refused(logIn(username, "wrong horse", { Cookie: device }), 401, "wrong_login");
    assert.equal((await logIn(username, PASSWORD, { Cookie: device })).status, 200);
    // With the address as well, and nowhere else.
    assert.equal((await logIn(email, `${PASSWORD} by email`, { Cookie: device })).status, 200);
    // The limit gives back a try every two seconds, and the email may have taken longer.
    await lockOut(username);
    await refused(post("/device/open", { token }), 410, "bad_link");
  },
  async "strangers can send someone three links an hour, and use up only their own kind"() {
    const { username, email } = await signUp();
    for (let i = 0; i < 8; i++) assert.equal((await post("/forgot", { username })).status, 204);
    // This one is asked for last, so whatever else was coming is there when it is.
    const device = await deviceLink(username, email);
    const resets = mailbox.mails.filter((m) => m.to === email && m.subject.includes("new password"));
    assert.equal(resets.length, 3);
    assert.equal((await post("/device/open", { token: device })).status, 200);
    // All of them work, so that a stranger who asks can't break the owner's.
    for (const m of resets) assert.equal((await post("/reset/start", { token: linkOf(m, "reset") })).status, 200);
  },
  async "an address the service refuses doesn't hold up the others"() {
    await begin(newName(), { email: `nobody_${newAddress()}` });
    const { email } = await signUp();
    assert.ok(email);
  },
};
const stuckTest = {
  async "an email service that never answers holds up neither logins nor chat"() {
    const { username, email, cookie } = await signUp(), people = [];
    // Enough that no name gets more logins than it may.
    for (let i = 0; i < 10; i++) people.push((await signUp()).username);
    const c = await openLive(cookie);
    const median = (all) => all.sort((a, b) => a - b)[all.length >> 1];
    // In turns, because this computer changes its speed by itself.
    const times = { quiet: { login: [], ack: [] }, stuck: { login: [], ack: [] } };
    const measure = async (into) => {
      for (let i = 0; i < 25; i++) {
        const t = performance.now(); assert.equal((await logIn(people[i % 10])).status, 200); into.login.push(performance.now() - t);
        const u = performance.now(); await c.deliver(username, "to myself"); into.ack.push(performance.now() - u);
      }
    };
    for (let round = 0; round < 3; round++) {
      await measure(times.quiet);
      // The server sends one email after the other, and one that is under way would be stuck for 30 seconds.
      await mailbox.idle();
      mailbox.hold();
      const visits = mailbox.visits;
      assert.equal((await post("/forgot", { username })).status, 204);
      while (mailbox.visits === visits) await new Promise((r) => setTimeout(r, 20));
      await measure(times.stuck);
      mailbox.release();
      await mailbox.next(email, "new password");
    }
    const [login, ack] = ["login", "ack"].map((what) => [median(times.quiet[what]), median(times.stuck[what])]);
    console.log(`      login ${login.map((n) => n.toFixed(1)).join(" -> ")} ms, ack ${ack.map((n) => n.toFixed(1)).join(" -> ")} ms`);
    for (const [quiet, stuck] of [login, ack]) assert.ok(stuck < 2 * quiet + 5, `${quiet} ms became ${stuck} ms`);
    c.sock.destroy();
  },
};
/** Someone at Google. The mailbox is one that Google runs. */
const newPerson = (change = {}) => { const sub = `1${randomBytes(8).readBigUInt64BE()}`; return { sub, email: `g${sub}@gmail.com`, ...change }; };
/** A browser that presses the button. Answers its cookies and where it is sent. */
async function go(cookie = "", body = {}) {
  const r = await post("/login/google", body, { Cookie: cookie });
  assert.equal(r.status, 200);
  const [value, ...rules] = r.headers.get("set-cookie").split("; ");
  assert.match(value, /^visit=[0-9a-f]{64}$/); assert.deepEqual(rules.sort(), ["HttpOnly", "Max-Age=600", "Path=/", "SameSite=Lax"]);
  return { cookie: [cookie, cookieOf(r)].filter(Boolean).join("; "), url: (await r.json()).url };
}
/** Follows Google's way back. */
async function comeBack(cookie, back) {
  const r = await fetch(base + back.pathname + back.search, { redirect: "manual", headers: { Cookie: cookie, "X-Forwarded-For": somewhere() } });
  assert.equal(r.status, 303); assert.equal(r.headers.get("location"), "/#visit=");
  assert.equal(r.headers.get("cache-control"), "no-store"); assert.equal(r.headers.get("referrer-policy"), "no-referrer");
}
/** Asks how it went until that is known. */
async function outcome(cookie) {
  for (;;) {
    const r = await post("/visit", {}, { Cookie: cookie });
    if (r.status !== 202) return r;
    await new Promise((ok) => setTimeout(ok, 20));
  }
}
/** All of it, for someone who agrees. */
async function through(person, how, cookie, body) {
  const at = await go(cookie, body);
  await comeBack(at.cookie, google.agree(at.url, person, how));
  return { cookie: at.cookie, answer: await outcome(at.cookie) };
}
const join = (cookie, change = {}) => post("/visit/register", { username: newName(), recovery: newRecovery(), ...change }, { Cookie: cookie });

const googleTests = {
  async "someone new signs up through Google without a password, chats at once, and is known the next time"() {
    const person = newPerson(), { cookie, answer } = await through(person), username = newName();
    assert.deepEqual(await answer.json(), { stage: "new", email: person.email, confirmed: true });
    await refused(join(cookie, { username, email: newAddress() }), 400, "bad_request");
    await refused(join(cookie, { username: "a b" }), 422, "bad_username");
    await refused(join(cookie, { username: myself }), 409, "username_taken");
    const r = await join(cookie, { username: username.toUpperCase() });
    assert.equal(r.status, 201);
    const user = await r.json();
    assert.equal(user.username, username); assert.equal(user.must_confirm, false);
    assert.equal(await knock(cookieOf(r)), 101);
    assert.deepEqual(await waysOf(cookieOf(r)), { email: person.email, asked: "", password: false, logins: ["google"] });
    await refused(post("/visit", {}, { Cookie: cookie }), 410, "bad_visit");
    // The address at Google may change. The person stays the same.
    const again = await through({ ...person, email: newPerson().email });
    assert.equal(again.answer.status, 200);
    assert.deepEqual(await again.answer.json(), user);
    assert.equal(await (await me(cookieOf(again.answer))).json().then((u) => u.username), username);
    const q = google.questions.find((f) => f.code_verifier);
    assert.ok(q.code_verifier.length >= 43);
  },
  async "an address that Google doesn't run is sent our own link"() {
    const person = newPerson({ email: newAddress() }), { cookie, answer } = await through(person);
    assert.deepEqual(await answer.json(), { stage: "new", email: person.email, confirmed: false });
    await refused(join(cookie), 422, "email_required");
    const r = await join(cookie, { email: person.email });
    assert.equal(r.status, 201); assert.equal((await r.json()).must_confirm, true);
    assert.equal(await knock(cookieOf(r)), 403);
    // Without a password they can still correct it, but only until it is confirmed.
    const typo = newAddress(), Cookie = cookieOf(r);
    assert.equal((await post("/email", { email: typo }, { Cookie })).status, 204);
    assert.equal((await waysOf(Cookie)).asked, typo);
    assert.equal((await post("/email", { email: person.email }, { Cookie })).status, 204);
    await mailbox.next(typo, "Confirm", 1500).then((m) => refused(post("/email/confirm", { token: linkOf(m, "confirm") }), 410, "bad_link"), () => {});
    await refused(post("/email", { email: typo }, { Cookie: (await begin()).cookie }), 401, "wrong_login");
    assert.equal((await post("/email/confirm", { token: linkOf(await mailbox.next(person.email, "Confirm"), "confirm") })).status, 200);
    assert.equal(await knock(cookieOf(r)), 101);
    await refused(post("/email", { email: typo }, { Cookie }), 401, "wrong_login");
  },
  async "an address that belongs to an account opens nothing, and its owner can connect Google after giving the password"() {
    const person = newPerson(), user = await signUp(undefined, { email: person.email }), Cookie = user.cookie;
    await refused((await through(person)).answer, 409, "address_in_use");
    await refused(post("/login/google", { secret: secretOf("wrong horse") }, { Cookie }), 401, "wrong_login");
    await refused(post("/login/google", { secret: secretOf(PASSWORD) }), 401, "not_logged_in");
    const live = await openLive(Cookie), other = await openLive(cookieOf(await logIn(user.username)));
    const { answer } = await through(person, {}, Cookie, { secret: secretOf(PASSWORD) });
    assert.equal((await answer.json()).stage, "connected");
    assert.deepEqual(await other.json(), { type: "account", changed: "login" });
    assert.match((await mailbox.next(person.email, "was changed")).text, /connected to a Google account[^]*then disconnect Google under/);
    assert.equal((await (await through(person)).answer.json()).username, user.username);
    // Someone else can't have the same login, and nobody two of them.
    const ben = await signUp();
    await refused((await through(person, {}, ben.cookie, { secret: secretOf(PASSWORD) })).answer, 409, "connected_already");
    await refused((await through(newPerson(), {}, Cookie, { secret: secretOf(PASSWORD) })).answer, 409, "connected_already");
    await refused(post("/disconnect", { provider: "google", secret: secretOf("wrong horse") }, { Cookie }), 401, "wrong_login");
    assert.equal((await post("/disconnect", { provider: "google", secret: secretOf(PASSWORD) }, { Cookie })).status, 204);
    assert.deepEqual((await waysOf(Cookie)).logins, []);
    // Whoever came in through it is out, and whoever took it away is not.
    await other.closed(4001);
    assert.equal(await knock(Cookie), 101);
    await refused((await through(person)).answer, 409, "address_in_use");
    live.sock.destroy(); other.sock.destroy();
  },
  async "nobody can lose their only way in, and a link by email gives a first password"() {
    const person = newPerson(), { cookie } = await through(person), username = newName();
    const own = cookieOf(await join(cookie, { username }));
    for (const secret of ["", secretOf(PASSWORD)]) await refused(post("/disconnect", { provider: "google", secret }, { Cookie: own }), 401, "wrong_login");
    const token = await resetLink(username, person.email);
    assert.equal((await post("/reset", { token, key_version: 1, password: newPassword(), recovery: newRecovery() })).status, 200);
    const now = cookieOf(await logIn(username));
    assert.deepEqual(await waysOf(now), { email: person.email, asked: "", password: true, logins: ["google"] });
    assert.equal((await post("/disconnect", { provider: "google", secret: secretOf(PASSWORD) }, { Cookie: now })).status, 204);
  },
  async "someone without a password deletes their account by logging in with Google once more and opening a link"() {
    const person = newPerson(), { cookie } = await through(person), username = newName(), Cookie = cookieOf(await join(cookie, { username }));
    const visit = (at) => at.cookie;
    await refused(post("/delete", {}, { Cookie }), 410, "bad_visit");
    await refused(post("/delete", { secret: "" }, { Cookie }), 401, "wrong_login");
    await refused((await through(newPerson(), {}, Cookie, { delete: true })).answer, 409, "other_login");
    // Coming back proves who they are, and deletes nothing yet.
    const back = await through(person, {}, Cookie, { delete: true });
    assert.equal((await back.answer.json()).stage, "proved");
    assert.equal((await me(Cookie)).status, 200);
    // It counts for their own account only.
    const ben = await signUp();
    await refused(post("/delete", {}, { Cookie: `${ben.cookie}; ${visit(back).split("; ").at(-1)}` }), 410, "bad_visit");
    await refused(post("/login/google", { delete: true }, { Cookie: ben.cookie }), 400, "bad_request");
    await refused(post("/login/google", { delete: true }), 401, "not_logged_in");
    const asked = await post("/delete", {}, { Cookie: visit(back) });
    assert.equal(asked.status, 202); assert.deepEqual(await asked.json(), { email: person.email });
    // The visit is used up, and the account is still there.
    await refused(post("/delete", {}, { Cookie: visit(back) }), 410, "bad_visit");
    const c = await openLive(Cookie), token = linkOf(await mailbox.next(person.email, "Delete your"), "delete");
    for (const path of ["/email/confirm", "/device/open", "/reset/start"]) await refused(post(path, { token }), 410, "bad_link");
    await refused(post("/delete/confirm", { token: hex(32) }), 410, "bad_link");
    await refused(post("/delete/confirm", { token }, { Origin: "https://evil.example" }), 403, "bad_origin");
    // Opened where someone else is logged in, it leaves them alone.
    const r = await post("/delete/confirm", { token }, { Cookie: ben.cookie });
    assert.equal(r.status, 200); assert.deepEqual(await r.json(), { username }); assert.deepEqual(r.headers.getSetCookie(), []);
    await c.closed(4001);
    assert.equal((await me(Cookie)).status, 401); assert.equal((await me(ben.cookie)).status, 200);
    await refused(post("/delete/confirm", { token }), 410, "bad_link");
    await mailbox.next(person.email, "was deleted");
    // Google knows them, and we don't any more.
    assert.equal((await (await through(person)).answer.json()).stage, "new");
  },
  async "only the browser that began gets in, once, with the right state"() {
    const person = newPerson(), a = await go(), b = await go(), back = google.agree(a.url, person);
    // Someone else's login, opened in this browser.
    await comeBack(b.cookie, back);
    await refused(outcome(b.cookie), 410, "bad_visit");
    await comeBack("", back);
    await refused(outcome(""), 410, "bad_visit");
    const asked = google.questions.length;
    assert.ok(!google.questions.some((f) => f.code === back.searchParams.get("code")), "the server used a code that wasn't meant for it");
    await comeBack(a.cookie, back);
    assert.equal((await outcome(a.cookie)).status, 200);
    await comeBack(a.cookie, back);
    await refused(outcome(a.cookie), 410, "bad_visit");
    assert.equal(google.questions.filter((f) => f.code === back.searchParams.get("code")).length, 1, `asked ${google.questions.length - asked} times`);
    for (const name of ["state", "code"]) {
      const c = await go(), wrong = google.agree(c.url, person);
      if (name === "state") wrong.searchParams.set("state", hex(32)); else wrong.searchParams.set("code", "4/made-up");
      await comeBack(c.cookie, wrong);
      await refused(outcome(c.cookie), 410, name === "state" ? "bad_visit" : "visit_failed");
    }
  },
  async "whoever says no at Google, or gets an answer that isn't right, isn't let in"() {
    const no = await go();
    await comeBack(no.cookie, Google.refuse(no.url));
    await refused(outcome(no.cookie), 410, "visit_failed");
    const past = Math.floor(Date.now() / 1000) - 120;
    for (const how of [{ claims: { nonce: hex(32) } }, { claims: { aud: "them.apps.example" } }, { claims: { iss: "https://evil.example" } }, { claims: { exp: past } }, { claims: { sub: undefined } },
      { raw: "nonsense" }, { raw: "{}" }, { raw: "", status: 500 }, { raw: "x".repeat(100_000) }]) await refused((await through(newPerson(), how)).answer, 410, "visit_failed");
  },
  async "another site can't begin a login, and Google connects only the account that asked"() {
    for (const path of ["/login/google", "/visit", "/visit/register", "/disconnect"]) await refused(post(path, {}, { Origin: "https://evil.example" }), 403, "bad_origin");
    const ada = await signUp(), ben = await signUp(), at = await go(ada.cookie, { secret: secretOf(PASSWORD) });
    const visit = at.cookie.split("; ")[1];
    await comeBack(at.cookie, google.agree(at.url, newPerson()));
    // Someone else has logged in here meanwhile.
    await refused(outcome(`${ben.cookie}; ${visit}`), 410, "bad_visit");
    assert.deepEqual((await waysOf(ada.cookie)).logins, []); assert.deepEqual((await waysOf(ben.cookie)).logins, []);
    const again = await go(ada.cookie, { secret: secretOf(PASSWORD) });
    await comeBack(again.cookie, google.agree(again.url, newPerson()));
    await refused(join(again.cookie), 410, "bad_visit");
  },
};
const stuckGoogle = {
  async "while Google never answers, logins and messages are as fast as before"() {
    const { username, cookie } = await signUp(), c = await openLive(cookie), times = { quiet: [], stuck: [] }, waiting = [];
    const measure = async (into) => { for (let i = 0; i < 40; i++) { const t = performance.now(); await me(cookie); await c.deliver(username, "to myself"); into.push(performance.now() - t); } };
    for (let round = 0; round < 3; round++) {
      await measure(times.quiet);
      google.hold();
      const asked = google.questions.length;
      for (let i = 0; i < 3; i++) { const at = await go(); await comeBack(at.cookie, google.agree(at.url, newPerson())); waiting.push(at.cookie); }
      while (google.questions.length === asked) await new Promise((r) => setTimeout(r, 10));
      await measure(times.stuck);
      google.release();
      for (const one of waiting.splice(0)) assert.equal((await outcome(one)).status, 200);
    }
    const [quiet, stuck] = [times.quiet, times.stuck].map((all) => all.sort((a, b) => a - b)[all.length >> 1]);
    console.log(`      a look and a message ${quiet.toFixed(1)} -> ${stuck.toFixed(1)} ms`);
    assert.ok(stuck < 2 * quiet + 5, `${quiet} ms became ${stuck} ms`);
    c.sock.destroy();
  },
};
const withoutEmail = {
  async "a server without email says so"() {
    const { cookie, username } = await signUp();
    assert.deepEqual(await (await fetch(`${base}/ways`)).json(), { email: false, logins: [], signups: true });
    await refused(setEmail(cookie, newAddress()), 404, "no_email");
    await refused(register(newName(), {}, { email: newAddress() }), 404, "no_email");
    assert.equal((await (await me(cookie)).json()).must_confirm, false);
    await refused(post("/email/again", {}, { Cookie: cookie }), 404, "no_email");
    for (const path of ["/forgot", "/device"]) await refused(post(path, { username }), 404, "no_email");
    for (const path of ["/reset/start", "/device/open", "/email/confirm"]) await refused(post(path, { token: hex(32) }), 410, "bad_link");
  },
};
/** For a server with SIGNUPS=off, which has no accounts. */
const closed = {
  async "a closed server takes no new account, however they come"() {
    assert.deepEqual(await (await fetch(`${base}/ways`)).json(), { email: true, logins: ["google"], signups: false });
    await refused(post("/register/start", { username: newName() }), 403, "signups_closed");
    await refused(register(newName()), 403, "signups_closed");
    const { cookie, answer } = await through(newPerson());
    await refused(answer, 403, "signups_closed");
    // That login is over, and there was no other way on.
    await refused(post("/visit", {}, { Cookie: cookie }), 410, "bad_visit");
    await refused(join(cookie), 403, "signups_closed");
  },
  async "a closed server still answers whoever has an account"() {
    assert.equal((await post("/login/start", { username: newName() })).status, 200);
    await refused(logIn(newName()), 401, "wrong_login");
  },
};
const part = process.argv[3];
if (part !== "closed") ({ cookie: session, username: myself } = await signUp());
let count = 0, failed = 0;
async function check(tests, together = false) {
  const all = Object.entries(tests).map(([name, run]) => async () => {
    const t = performance.now();
    count++;
    try { await run(); console.log(`ok    ${name} (${Math.round(performance.now() - t)} ms)`); }
    catch (e) { failed++; console.log(`FAIL  ${name}\n      ${e.message}`); }
  });
  if (together) await Promise.all(all.map((run) => run()));
  else for (const run of all) await run();
}
if (part === "closed") await check(closed);
else if (part !== "email") await check(tests);
if (part !== "chat" && part !== "closed") {
  if (mailbox) { await check(google ? { ...emailTests, ...googleTests } : emailTests, true); await check(stuckTest); if (google) await check(stuckGoogle); }
  else { console.log("SMTP_PORT isn't set, so what needs email is not checked"); await check(withoutEmail); }
}
console.log(failed ? `${failed} of ${count} failed` : `all ${count} passed`);
process.exit(failed ? 1 : 0);
