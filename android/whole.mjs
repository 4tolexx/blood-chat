// Uses the installed app from outside, as a person does, because these checks kill it.
//   blood build && node android/whole.mjs [SERIAL]           nothing gets lost, doubled or given away
//   blood build && node android/whole.mjs SERIAL long        the time a long history takes, without a verdict
// Needs Node 22 (and sqlite3 for `long`), a running emulator (see emulator.sh) and a debug build. It installs the app from scratch,
// and brings its own server and database.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

if (typeof WebSocket === "undefined") { console.error(`This needs Node 22 or later. This is Node ${process.version}.`); process.exit(2); }
const [serial = "emulator-5556", mode = "whole"] = process.argv.slice(2);
const root = join(import.meta.dirname, "..");
const APP = "dev.bloodchat.app";
const APK = join(root, "android/app/build/outputs/apk/debug/app-debug.apk");
const ADB = join(process.env.ANDROID_HOME ?? join(homedir(), "Android/Sdk"), "platform-tools/adb");
for (const file of [join(root, "blood_chat"), APK, ADB]) if (!existsSync(file)) { console.error(`There is no ${file}. Build it first.`); process.exit(2); }

const work = mkdtempSync(join(tmpdir(), "blood-chat-android-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = promisify(execFile);
const began = Date.now();
const say = (text) => console.log(`${((Date.now() - began) / 1000).toFixed(1).padStart(6)} s  ${text}`);

async function until(what, ready, ms = 20_000) {
  const stop = Date.now() + ms;
  for (;;) {
    const v = await ready();
    if (v) return v;
    if (Date.now() > stop) throw new Error(`waited ${ms} ms for: ${what}`);
    await sleep(50);
  }
}

// The server, and a wire in between that remembers all that went over it.

const free = () => new Promise((done) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => done(port)); }); });
const port = await free();
const site = `http://127.0.0.1:${port}`;
let server;
async function startServer() {
  server = spawn(join(root, "blood_chat"), { cwd: root, stdio: "ignore", env: { ...process.env, PORT: port, DATABASE: join(work, "chat.db") } });
  await until("the server", () => fetch(`${site}/healthz`).then((r) => r.ok, () => false));
}
const killServer = () => new Promise((done) => { server.once("exit", done); server.kill("SIGKILL"); });

let heard = "", complete, pages = [];
const wire = net.createServer((phone) => {
  const there = net.connect(port, "127.0.0.1");
  for (const [from, to] of [[phone, there], [there, phone]]) {
    // Otherwise each answer waits up to 40 ms for company.
    from.setNoDelay(true);
    from.on("data", (d) => {
      if (mode === "whole") heard += d.toString("latin1");
      else if (d.includes('"more":false')) complete ??= Date.now();
      else if (d.includes('"more":true')) pages.push(Date.now());
    });
    from.on("error", () => to.destroy());
    from.on("close", () => to.destroy());
    from.pipe(to);
  }
});
await new Promise((done) => wire.listen(0, "127.0.0.1", done));

// The phone.

const adb = (...what) => run(ADB, ["-s", serial, ...what], { maxBuffer: 1 << 29, encoding: "latin1" }).then((r) => r.stdout);
const shell = (command) => adb("shell", command);
const asApp = (command) => shell(`run-as ${APP} sh -c '${command}'`);
const plain = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(n)).replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

/** Everything on the screen: its words, its name for a screen reader, and its middle. */
async function look() {
  const xml = await shell("rm -f /sdcard/w.xml; uiautomator dump /sdcard/w.xml >/dev/null 2>&1; cat /sdcard/w.xml 2>/dev/null; true");
  return [...Buffer.from(xml, "latin1").toString("utf8").matchAll(/<node [^>]*>/g)].map(([node]) => {
    const get = (name) => plain(node.match(new RegExp(` ${name}="([^"]*)"`))?.[1] ?? "");
    const [l, t, r, b] = get("bounds").match(/-?\d+/g).map(Number);
    return { app: get("package"), text: get("text"), name: get("content-desc"), x: (l + r) >> 1, y: (t + b) >> 1, top: t, bottom: b };
  });
}
const named = (label) => (n) => n.text === label || n.name === label;
async function find(label, match = named(label)) {
  let nodes = [];
  try { return await until(label, async () => (nodes = await look()).find(match), 40_000); } catch (e) {
    throw new Error(`${e.message}. On the screen: ${nodes.map((n) => n.text || n.name).filter(Boolean).join(" | ")}`);
  }
}
const tap = async (label, match) => { const n = await find(label, match); await shell(`input tap ${n.x} ${n.y}`); return n; };
/** The keyboard may cover what comes next, and Back closes it. */
async function fill(label, text) {
  await tap(label, (n) => n.name === label);
  await sleep(600);
  await shell(`input text '${text}'`);
  if (/mInputShown=true/.test(await shell("dumpsys input_method"))) { await shell("input keyevent 4"); await sleep(400); }
}
const open = () => shell(`am start -W -n ${APP}/bloodchat.MainActivity`);

// Other people, who use the page's own keys.

const name = (what) => what + Array.from({ length: 10 }, () => "abcdefghijkmnpqrstuvwxyz"[Math.floor(Math.random() * 24)]).join("");
const other = async (...what) => (await run(process.execPath, [join(root, "android/other-client.mjs"), what[0], site, ...what.slice(1)])).stdout.trim().split("\n");

/** Someone who mostly listens, and has every message as the server told it. */
class Friend {
  got = new Map();
  constructor(name, cookie) { this.name = name; this.cookie = cookie; this.connect(); }
  connect() {
    if (this.gone) return;
    const ws = this.ws = new WebSocket(`${site.replace("http", "ws")}/ws`, { headers: { Cookie: this.cookie, Origin: site } });
    const sync = () => ws.send(JSON.stringify({ type: "sync", after_id: Math.max(0, ...this.got.keys()) }));
    ws.onopen = sync;
    ws.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      if (m.type === "message" && m.to === this.name) this.got.set(m.id, m.body);
      if (m.type === "ack") this.acked = true;
      if (m.type === "sync_done") { if (m.more) sync(); else this.live = true; }
    };
    // Node 22 says only "error" of a connection that was refused, and "close" as well of one that broke.
    let over = false;
    ws.onerror = ws.onclose = () => { if (!over) { over = true; setTimeout(() => this.connect(), 300); } };
  }
  /** Someone who never wrote is owed only a few messages. */
  async greet(who) {
    await until("the other person's connection", () => this.live);
    this.ws.send(JSON.stringify({ type: "send", client_id: "greeting", to: who, body: "Hello" }));
    await until("the greeting to be stored", () => this.acked);
  }
  bodies() { return [...this.got].sort(([a], [b]) => a - b).map(([, body]) => body); }
  leave() { this.gone = true; this.ws.close(); }
}
/** Makes an account as the page does, and logs in for its cookie. */
async function friend(username) {
  const { fromPassword, prepare } = await import("../web/keys.js");
  await other("signup", username, "correct horse battery");
  await prepare(`data:application/wasm;base64,${readFileSync(join(root, "web/argon2id.wasm")).toString("base64")}`);
  const post = (path, body) => fetch(site + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const { secret } = await fromPassword("correct horse battery", await (await post("/login/start", { username })).json());
  return new Friend(username, (await post("/login", { username, secret })).headers.get("set-cookie").split(";")[0]);
}

// Nothing gets lost, doubled or given away.

/** Every way in which a secret could have been written down. */
function forms(secret) {
  const raw = [Buffer.from(secret)];
  if (/^([0-9a-f]{2}){16,}$/i.test(secret)) raw.push(Buffer.from(secret, "hex"));
  else if (/^[\w+/-]{22,}={0,2}$/.test(secret)) raw.push(Buffer.from(secret, "base64"));
  const all = raw.flatMap((b) => [b, ...["hex", "base64", "base64url"].map((how) => Buffer.from(b.toString(how).replace(/=+$/, "")))]);
  return [...all, Buffer.from(raw[0].toString("hex").toUpperCase()), Buffer.from(secret, "utf16le")];
}
/** Which secrets are in the app's own files, and which are in the log. */
async function search(secrets, log) {
  const files = Buffer.from(await adb("exec-out", `run-as ${APP} tar -c -f - .`), "latin1");
  assert(files.includes("SQLite format 3"), "the app's files are really there");
  await sleep(500);
  const places = { files, log: readFileSync(log) };
  return Object.entries(places).flatMap(([place, bytes]) => Object.entries(secrets).filter(([, s]) => forms(s).some((f) => bytes.includes(f))).map(([what]) => `${what} in the ${place}`));
}

async function whole() {
  const COUNT = 100;
  const [me, ben] = [name("me_"), name("ben_")];
  const password = `pw-${name("")}-9`;
  const his = await friend(ben);

  const log = join(work, "log");
  // Android 17 logs what this script tells it to type, under the name adbd. That isn't the app's doing.
  const listening = spawn(ADB, ["-s", serial, "logcat", "-b", "main,system,crash", "-T", "1", "adbd:S", "*:V"], { stdio: ["ignore", "pipe", "ignore"] });
  listening.stdout.pipe(createWriteStream(log));

  try {
    await open();
    await tap("Create an account");
    await fill("Username", me);
    await fill("Password", password);
    await tap("Create account");
    await tap("Show the key");
    const recovery = (await find("the recovery key", (n) => /^[0-9A-Z]{4}(-[0-9A-Z]{4}){7}$/.test(n.name))).name;
    await fill("Type its last 4 characters, to show that you have it", recovery.slice(-4));
    await tap("I have saved it");
    await find("Account");
    say("signed up on the phone");
    await his.greet(me);

    /** Goes to the conversation, wherever the app is, and says how many of the messages are there. */
    async function talk() {
      let nodes;
      await until("the app", async () => {
        nodes = await look();
        // Android removes the screen of a dead app a moment later, and with it one that was just asked for.
        if (!nodes.some((n) => n.app === APP)) await open();
        return nodes.some((n) => n.name === "Message" || n.text === "Account");
      }, 40_000);
      if (!nodes.some((n) => n.name === "Message")) {
        if (nodes.some(named(ben))) await tap(ben);
        else { await fill("Write to", ben); await tap("Open"); }
      }
      await tap("Message", (n) => n.name === "Message");
      await sleep(700);
      let send;
      await until("Send", async () => (send = (nodes = await look()).find(named("Send"))));
      const last = Math.max(0, ...nodes.map((n) => Number(n.text.match(/^whole-(\d+)-x$/)?.[1] ?? 0)));
      return { send, last };
    }

    // The app ends five times and the server twice, at moments nobody chose.
    const moments = new Set();
    while (moments.size < 7) moments.add(5 + Math.floor(Math.random() * (COUNT - 10)));
    const [a, b, ...kills] = [...moments].sort(() => Math.random() - .5);
    let back = 0, again = 0;
    let { send } = await talk();
    for (let i = 1; i <= COUNT; i++) {
      // Letters go through the keyboard's own program, and a tap doesn't, so it could overtake them.
      await shell(`input text whole-${i}-x; sleep 0.15; input tap ${send.x} ${send.y}`);
      if (i === back) { await startServer(); say(`the server is back, at message ${i}`); back = 0; }
      if (i === a || i === b) {
        if (back) await startServer();
        await killServer(); back = Math.min(COUNT, i + 6);
        say(`the server is killed after message ${i}`);
      }
      if (kills.includes(i)) {
        kills.splice(kills.indexOf(i), 1);
        await sleep(Math.random() * 150);
        if (i % 2) await shell(`am force-stop ${APP}`); else await asApp(`kill -9 $(pidof ${APP})`).catch(() => {});
        await sleep(300);
        await open();
        const now = await talk();
        send = now.send;
        // A person sees what is there and goes on from it. Only what was sent at that very moment may be missing.
        assert(now.last === i || now.last === i - 1, `after message ${i} the phone still has ${now.last}`);
        if (now.last < i) again++;
        say(`the app is killed after message ${i}, and has ${now.last}`);
        i = now.last;
      }
    }
    if (back) await startServer();
    const wanted = Array.from({ length: COUNT }, (_, i) => `whole-${i + 1}-x`);
    await until("all messages at the other person", () => his.bodies().length >= COUNT, 60_000);
    // Something sent twice could still be on its way.
    await sleep(3_000);
    // On a busy computer a tap may still come between two letters. The rest then goes with the next message.
    assert.equal(his.bodies().join(""), wanted.join(""));
    assert.equal(his.bodies().length, COUNT);
    say(`${ben} has each of the ${COUNT} messages once, in order; ${again} had to be typed again`);

    const secrets = {
      "the password": password,
      "the recovery key": recovery,
      "the recovery key without hyphens": recovery.replaceAll("-", ""),
      "the account key": (await other("login", me, password))[0],
    };
    [...new Set([...heard.matchAll(/session=([^;\s]{16,})/g)].map((m) => m[1]))].forEach((s, i) => { secrets[`cookie ${i + 1}`] = s; });
    [...new Set([...heard.matchAll(/"secret":"([0-9a-f]{64})"/g)].map((m) => m[1]))].forEach((s, i) => { secrets[`login secret ${i + 1}`] = s; });
    assert(secrets["cookie 1"] && secrets["login secret 2"], "the wire showed a cookie and both secrets");
    assert.deepEqual(await search(secrets, log), []);
    assert(!readFileSync(log).includes("whole-"), "no message is in the log");
    say(`none of ${Object.keys(secrets).length} secrets is in the app's files or the log`);

    // The same search has to find each of them where one is.
    for (const [what, secret] of Object.entries(secrets)) {
      await asApp(`echo ${secret} > files/planted`);
      await shell(`log -t planted ${secret}`);
      const found = await until(`${what}, planted`, async () => { const f = await search({ [what]: secret }, log); return f.length === 2 && f; });
      assert.deepEqual(found, [`${what} in the files`, `${what} in the log`]);
      await asApp("rm files/planted");
    }
    say("the same search finds each of them when it is planted");
  } finally {
    listening.kill();
    his.leave();
  }
}

// How long a long history takes.

async function long() {
  const COUNT = 50_000, TALKS = 20;
  const me = name("me_");
  const people = Array.from({ length: TALKS }, () => name("p_"));
  for (const who of [me, ...people]) await other("signup", who, "correct horse battery");
  await killServer();
  const from = Date.now() - COUNT * 60_000;
  // Half of all messages are with the first of them.
  const sql = `BEGIN;
    CREATE TEMP TABLE p AS SELECT row_number() OVER (ORDER BY id) - 1 AS n, id FROM users WHERE username LIKE 'p\\_%' ESCAPE '\\';
    WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < ${COUNT}),
      t AS (SELECT i, (SELECT id FROM users WHERE username = '${me}') AS me, (SELECT id FROM p WHERE n = CASE WHEN i % 2 THEN i / 2 % ${TALKS} ELSE 0 END) AS peer FROM c)
      INSERT INTO messages(sender_id, recipient_id, client_id, body, created_at)
      SELECT CASE WHEN i % 5 < 2 THEN me ELSE peer END, CASE WHEN i % 5 < 2 THEN peer ELSE me END, 'long-' || i,
        'Message ' || i || substr(' and some more words, because people do not all write equally much, and a list of lines that are all alike is easier to draw than a real one', 1, i * 37 % 140), ${from} + i * 60000 FROM t ORDER BY i;
    INSERT INTO talks(user_id, peer_id, wrote, last_read_id) SELECT DISTINCT sender_id, recipient_id, 1, 0 FROM messages;
    COMMIT; SELECT count(*) FROM messages;`;
  const { stdout } = await run("sqlite3", [join(work, "chat.db"), sql]);
  assert.equal(stdout.trim(), String(COUNT));
  await startServer();
  say(`${COUNT} messages with ${TALKS} people are on the server`);

  await open();
  await fill("Username", me);
  await fill("Password", "correct horse battery");
  await tap("Log in", (n) => n.text === "Log in");
  const start = Date.now();
  await until("the list", async () => (await look()).some(named("Account")), 60_000);
  say(`the list is there ${((Date.now() - start) / 1000).toFixed(1)} s after "Log in"`);
  await until("the newest message", async () => { const n = await look(); return n.some((x) => x.text.includes(`Message ${COUNT}`)) && !n.some(named("Getting your messages…")); }, 120_000);
  const gaps = pages.slice(1).map((t, i) => t - pages[i]).sort((a, b) => a - b);
  say(`the server's last page came ${((complete - start) / 1000).toFixed(1)} s after it. A page took ${gaps[gaps.length >> 1]} ms, and at most ${gaps.at(-1)} ms`);

  const frames = async (what, act) => {
    await shell(`dumpsys gfxinfo ${APP} reset >/dev/null`);
    await act();
    const said = await shell(`dumpsys gfxinfo ${APP}`);
    const get = (label) => said.match(new RegExp(`${label}: (.*)`))?.[1].trim();
    say(`${what}: ${get("Total frames rendered")} frames, late ${get("Janky frames")}, half within ${get("50th percentile")}, 90% within ${get("90th percentile")}, 99% within ${get("99th percentile")}`);
  };
  const newest = (await look()).find((n) => n.text.includes(`Message ${COUNT}`));
  const size = (await shell("wm size")).match(/(\d+)x(\d+)/).slice(1).map(Number);
  const [x, high, low] = [size[0] >> 1, Math.round(size[1] * .3), Math.round(size[1] * .8)];
  await frames("opening the longest conversation", async () => { await shell(`input tap ${newest.x} ${newest.y}`); await find("Message", (n) => n.name === "Message"); });
  await tap("Back"); await find("Account");
  await frames("opening it again", async () => { await shell(`input tap ${newest.x} ${newest.y}`); await find("Message", (n) => n.name === "Message"); });
  await frames("30 quick swipes up through it", () => shell(`for i in $(seq 30); do input swipe ${x} ${high} ${x} ${low} 90; done; sleep 1`));
  const seen = (await look()).map((n) => Number(n.text.match(/^Message (\d+)/)?.[1] ?? 0)).filter(Boolean);
  say(`that reached message ${Math.min(...seen)} of ${COUNT}`);
  say((await shell(`dumpsys meminfo ${APP}`)).match(/TOTAL PSS: +\d+|TOTAL +\d+/)?.[0].replace(/ +/g, " ") + " KB of memory");
}

let failed;
try {
  await startServer();
  // From scratch: an earlier test may have left a database of another layout.
  await adb("uninstall", APP).catch(() => {});
  await adb("install", "-t", APK);
  await adb("reverse", "tcp:3000", `tcp:${wire.address().port}`);
  await (mode === "long" ? long() : whole());
} catch (e) { failed = e; }
await adb("uninstall", APP).catch(() => {});
wire.close();
server.kill("SIGKILL");
if (failed) { console.error(failed); console.error(`The log is in ${work}`); } else rmSync(work, { recursive: true });
process.exit(failed ? 1 : 0);
