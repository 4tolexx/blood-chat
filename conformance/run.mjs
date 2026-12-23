// Black-box checks against a running server. Needs Node 22 and no packages.
//   node conformance/run.mjs ws://127.0.0.1:3000/ws
// It creates accounts, so point the server at a throwaway DATABASE.
// Invalid frames go over a plain TCP socket, because a WebSocket client refuses to send them.
import net from "node:net";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";

const url = new URL(process.argv[2] ?? "ws://127.0.0.1:3000/ws");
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
const PASSWORD = "correct horse";
const newName = () => `t_${randomBytes(8).toString("hex")}`;
/** A JSON POST. `body` may be a string to send as it is. */
const post = (path, body = {}, headers = {}) => fetch(base + path, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const me = (cookie) => fetch(`${base}/me`, { headers: cookie ? { Cookie: cookie } : {} });
const cookieOf = (r) => r.headers.get("set-cookie").split(";")[0];
async function refused(response, status, code) {
  const r = await response;
  assert.equal(r.status, status);
  assert.equal(r.headers.get("set-cookie"), null, "a refusal must not set a cookie");
  assert.equal((await r.json()).code, code);
  return r;
}
async function signUp(username = newName()) {
  const r = await post("/register", { username, password: PASSWORD });
  assert.equal(r.status, 201);
  return { username, cookie: cookieOf(r), response: r };
}

let session; // Cookie of the account the WebSocket checks use.
const KEY = "dGhlIHNhbXBsZSBub25jZQ==";
const request = (headers = {}, path = url.pathname) => {
  const h = { Host: url.host, Upgrade: "websocket", Connection: "Upgrade", "Sec-WebSocket-Key": KEY, "Sec-WebSocket-Version": "13", Cookie: session, ...headers };
  return `GET ${path} HTTP/1.1\r\n` + Object.entries(h).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}\r\n`).join("") + "\r\n";
};
async function open(extra = "") {
  const c = new Raw();
  c.send(request(), extra);
  const head = await c.head();
  assert.match(head, /^HTTP\/1\.1 101 /);
  return c;
}

const tests = {
  async "register, look up, log out"() {
    const { username, cookie, response } = await signUp();
    const set = response.headers.get("set-cookie");
    assert.match(set, /^session=[0-9a-f]{64};/); assert.match(set, /HttpOnly/i); assert.match(set, /SameSite=Lax/i);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const user = await response.json();
    assert.equal(user.username, username);
    assert.deepEqual(await (await me(cookie)).json(), user);
    const out = await post("/logout", "", { Cookie: cookie });
    assert.equal(out.status, 204); assert.match(out.headers.get("set-cookie"), /^session=;.*Max-Age=0/i);
    await refused(me(cookie), 401, "not_logged_in");
  },
  async "log in again, whatever the case of the name"() {
    const { username, cookie } = await signUp();
    const r = await post("/login", { username: username.toUpperCase(), password: PASSWORD });
    assert.equal(r.status, 200);
    assert.notEqual(cookieOf(r), cookie);
    assert.equal((await (await me(cookieOf(r))).json()).username, username);
    assert.equal((await me(cookie)).status, 200, "the first session still works");
  },
  async "bad accounts are refused with a reason"() {
    const { username } = await signUp();
    await refused(post("/register", { username: username.toUpperCase(), password: PASSWORD }), 409, "username_taken");
    await refused(post("/register", { username: "a b", password: PASSWORD }), 422, "bad_username");
    await refused(post("/register", { username: newName(), password: "short" }), 422, "bad_password");
    await refused(post("/login", { username, password: "wrong horse" }), 401, "wrong_login");
    await refused(post("/login", { username: newName(), password: PASSWORD }), 401, "wrong_login");
    for (const body of ["", "{", "[]", "{}", '{"username":"ada"}', '{"username":1,"password":2}']) {
      await refused(post("/login", body), 400, "bad_request");
    }
    await refused(post("/login", {}, { "Content-Type": "text/plain" }), 415, "not_json");
    assert.equal((await post("/login", "x".repeat(5000))).status, 413);
    await refused(me(), 401, "not_logged_in");
    await refused(me("session=" + "0".repeat(64)), 401, "not_logged_in");
  },
  async "another site can't act for a user"() {
    const Origin = "http://evil.example";
    const { username, cookie } = await signUp();
    await refused(post("/login", { username, password: PASSWORD }, { Origin }), 403, "bad_origin");
    await refused(post("/register", { username: newName(), password: PASSWORD }, { Origin }), 403, "bad_origin");
    await refused(post("/logout", "", { Origin, Cookie: cookie }), 403, "bad_origin");
    assert.equal((await me(cookie)).status, 200);
  },
  async "guessing one account's password is slowed down"() {
    const { username } = await signUp();
    for (let i = 0; i < 5; i++) await refused(post("/login", { username, password: "wrong horse" }), 401, "wrong_login");
    const r = await refused(post("/login", { username, password: PASSWORD }), 429, "too_many_attempts");
    assert.ok(Number(r.headers.get("retry-after")) > 0);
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
  async "echo with a real WebSocket client, then a clean close"() {
    const ws = new WebSocket(url, { headers: { Cookie: session } });
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
    for (const text of ["hello", "", "héllo 👋", "x".repeat(MAX)]) {
      const got = new Promise((r) => { ws.onmessage = (e) => r(e.data); });
      ws.send(text);
      assert.equal(await got, text);
    }
    const closed = new Promise((r) => { ws.onclose = r; });
    ws.close(1000);
    const e = await closed;
    assert.equal(e.code, 1000); assert.ok(e.wasClean);
  },
  async "a frame sent in the same packet as the upgrade is answered"() {
    const c = await open(frame(TEXT, "early"));
    assert.equal(await c.text(), "early");
    c.sock.destroy();
  },
  async "half a frame with the upgrade, the rest later"() {
    const f = frame(TEXT, "split");
    const c = await open(f.subarray(0, 4));
    await new Promise((r) => setTimeout(r, 50));
    c.send(f.subarray(4));
    assert.equal(await c.text(), "split");
    c.sock.destroy();
  },
  async "one byte at a time"() {
    const c = await open();
    for (const b of frame(TEXT, "slow é")) { c.send([b]); await new Promise((r) => setTimeout(r, 1)); }
    assert.equal(await c.text(), "slow é");
    c.sock.destroy();
  },
  async "fragments join, with a ping answered between them"() {
    const c = await open();
    const e = Buffer.from("é");
    c.send(frame(TEXT, e.subarray(0, 1), { fin: false }), frame(PING, "hb"), frame(CONT, e.subarray(1)));
    const pong = await c.frame();
    assert.equal(pong.op, PONG); assert.equal(pong.body.toString(), "hb");
    assert.equal(await c.text(), "é");
    c.sock.destroy();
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
    const slow = await open(), ok = await open();
    slow.sock.pause();
    let gone = false; slow.sock.on("error", () => { gone = true; }); slow.sock.on("close", () => { gone = true; });
    const big = frame(TEXT, "x".repeat(MAX));
    for (let i = 0; i < 4000 && !gone; i++) {
      if (!slow.sock.write(big)) await new Promise((r) => setTimeout(r, 1));
    }
    assert.ok(gone, "server kept buffering for a client that never reads");
    ok.send(frame(TEXT, "still here")); assert.equal(await ok.text(), "still here");
    ok.sock.destroy();
  },
  async "200 connections at once, each gets its own messages"() {
    await Promise.all(Array.from({ length: 200 }, async (_, i) => {
      const c = await open(frame(TEXT, `early ${i}`));
      assert.equal(await c.text(), `early ${i}`);
      for (let j = 0; j < 20; j++) { c.send(frame(TEXT, `${i}:${j}`)); assert.equal(await c.text(), `${i}:${j}`); }
      if (i % 2) c.sock.destroy(); else { c.send(frame(CLOSE)); await c.closed(1000); }
    }));
  },
};

session = (await signUp()).cookie;
let failed = 0;
for (const [name, run] of Object.entries(tests)) {
  const t = performance.now();
  try { await run(); console.log(`ok    ${name} (${Math.round(performance.now() - t)} ms)`); }
  catch (e) { failed++; console.log(`FAIL  ${name}\n      ${e.message}`); }
}
console.log(failed ? `${failed} of ${Object.keys(tests).length} failed` : `all ${Object.keys(tests).length} passed`);
process.exit(failed ? 1 : 0);
