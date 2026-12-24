// Drives the real page in Chrome, against a server and a database of its own.
// Needs Node 22 and Chrome, and no packages.
//   blood build && node browser/run.mjs
// CHROME names another Chrome. SHOTS=dir also saves screenshots there.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (typeof WebSocket === "undefined") { console.error(`This needs Node 22 or later. This is Node ${process.version}.`); process.exit(2); }

const root = join(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "blood-chat-browser-"));
const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(what, ready, ms = 8000) {
  const stop = Date.now() + ms;
  for (;;) {
    const v = await ready();
    if (v) return v;
    if (Date.now() > stop) throw new Error(`waited ${ms} ms for: ${what}`);
    await sleep(25);
  }
}

// The server.

const port = await new Promise((done) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => done(p)); });
});
const site = `http://127.0.0.1:${port}`;
let server;
async function startServer() {
  server = spawn(join(root, "blood_chat"), { cwd: root, stdio: "inherit", env: { ...process.env, PORT: port, DATABASE: join(work, "chat.db") } });
  await until("the server", () => fetch(`${site}/healthz`).then((r) => r.ok, () => false));
}
async function stopServer(signal) {
  const gone = new Promise((r) => server.once("exit", r));
  server.kill(signal);
  await gone;
}

// Chrome, over its debugging protocol.

const chrome = spawn(process.env.CHROME ?? "google-chrome", ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${join(work, "chrome")}`, "--no-first-run", "--disable-gpu", "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
process.on("exit", () => chrome.kill());
const endpoint = await new Promise((done, fail) => {
  let text = "";
  chrome.stderr.on("data", (d) => { text += d; const m = /ws:\/\/\S+/.exec(text); if (m) done(m[0]); });
  chrome.once("error", fail);
  chrome.once("exit", () => fail(new Error(`Chrome stopped: ${text}`)));
});
const cdp = new WebSocket(endpoint);
await new Promise((r) => (cdp.onopen = r));
let calls = 0;
const waiting = new Map(), tabs = new Map();
cdp.onmessage = ({ data }) => {
  const m = JSON.parse(data);
  if (m.id) {
    const { done, fail } = waiting.get(m.id);
    waiting.delete(m.id);
    m.error ? fail(new Error(m.error.message)) : done(m.result);
  } else tabs.get(m.sessionId)?.event(m);
};
function call(method, params = {}, sessionId) {
  return new Promise((done, fail) => { waiting.set(++calls, { done, fail }); cdp.send(JSON.stringify({ id: calls, method, params, sessionId })); });
}

/** One browser tab. Tabs share a login only when they share a `profile`. */
class Tab {
  static async open(profile, { width = 1100, height = 720, dark = false, address = "/" } = {}) {
    const t = new Tab();
    t.problems = [];
    const { targetId } = await call("Target.createTarget", { url: "about:blank", browserContextId: profile });
    t.targetId = targetId;
    t.session = (await call("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    tabs.set(t.session, t);
    for (const d of ["Page", "Runtime", "Log"]) await t.call(`${d}.enable`);
    await t.call("Emulation.setFocusEmulationEnabled", { enabled: true });
    await t.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    if (dark) await t.call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
    await t.call("Page.navigate", { url: site + address });
    await t.until("the page", "!document.getElementById('door')?.hidden || !document.getElementById('app')?.hidden");
    return t;
  }
  call(method, params) { return call(method, params, this.session); }
  event({ method, params }) {
    if (method === "Runtime.exceptionThrown") this.problems.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    // Failed requests are part of some tests; anything else in the log, such as a blocked script, is a fault.
    if (method === "Log.entryAdded" && params.entry.level === "error" && params.entry.source !== "network") this.problems.push(params.entry.text);
    if (method === "Page.javascriptDialogOpening") this.call("Page.handleJavaScriptDialog", { accept: true });
  }
  async eval(expression) {
    const r = await this.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  until(what, expression, ms) { return until(what, () => this.eval(expression).catch(() => false), ms); }
  text(selector) { return this.eval(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? null`); }
  texts(selector) { return this.eval(`[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.innerText)`); }
  count(selector) { return this.eval(`document.querySelectorAll(${JSON.stringify(selector)}).length`); }
  visible(selector) { return this.eval(`document.querySelector(${JSON.stringify(selector)})?.checkVisibility() ?? false`); }
  async click(selector) {
    const at = await this.eval(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await this.call("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
  }
  async type(selector, text) { await this.click(selector); await this.call("Input.insertText", { text }); }
  async enter(shift = false) {
    const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", modifiers: shift ? 8 : 0 };
    await this.call("Input.dispatchKeyEvent", { type: "keyDown", ...key });
    await this.call("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  }
  async say(text) { await this.type("#body", text); await this.enter(); }
  async account(name, password, isNew) {
    if (isNew) await this.click("#switch");
    await this.type("#username", name);
    await this.type("#password", password);
    await this.click("#enter");
  }
  ready() { return this.until("the history", "!document.getElementById('app').hidden && document.getElementById('status').textContent === ''"); }
  async shot(name) {
    if (!shots) return;
    const { data } = await this.call("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
  }
}
const profile = async () => (await call("Target.createBrowserContext")).browserContextId;

// The checks. Each builds on the ones before it, as one story.

const PASSWORD = "correct horse battery";
let ada, ben, adaProfile, benProfile;
const checks = [
  ["a wrong login says so, and creating an account logs in", async () => {
    adaProfile = await profile();
    ada = await Tab.open(adaProfile);
    await sleep(shots ? 1800 : 0);
    await ada.shot("door");
    await ada.account("ada", PASSWORD);
    await ada.until("the reason", "document.getElementById('account-error').textContent.includes('match')");
    await ada.eval("document.getElementById('account').reset()");
    await ada.account("Ada", PASSWORD, true);
    await ada.ready();
    assert.equal(await ada.text("#me"), "ada");
    assert.equal(await ada.eval("document.getElementById('password').value"), "", "the password stayed in the page");
    assert.ok(await ada.visible("#no-talks"));
  }],
  ["a taken name is refused", async () => {
    benProfile = await profile();
    ben = await Tab.open(benProfile);
    await ben.account("ada", PASSWORD, true);
    await ben.until("the reason", "document.getElementById('account-error').textContent.includes('taken')");
    await ben.eval("document.getElementById('account').reset()");
    await ben.type("#username", "ben");
    await ben.type("#password", PASSWORD);
    await ben.click("#enter");
    await ben.ready();
  }],
  ["two people chat, and unread messages are counted", async () => {
    await ada.type("#find-name", "Ben");
    await ada.enter();
    await ada.until("the conversation", "document.getElementById('peer').textContent === 'ben'");
    await ada.say("Are you coming on Friday?");
    await ada.until("the ack", "document.querySelector('#messages .out:not(.waiting)')");
    await ben.until("the unread count", "document.querySelector('.count')?.textContent === '1'");
    assert.equal(await ben.eval("document.title"), "(1) Blood chat");
    await ben.click("#talks a");
    await ben.until("the message", "document.querySelector('#messages .in .body')?.textContent === 'Are you coming on Friday?'");
    await ben.until("the count to go", "!document.querySelector('.count') && document.title === 'Blood chat'");
    await sleep(300);
    assert.equal(await ada.text("#peer-status"), "", "a stranger was told something");
    assert.doesNotMatch(await ada.text("#messages .out .note"), /Read/);
    await ben.say("Yes, about seven.");
    await ada.until("the answer", "document.querySelector('#messages .in .body')?.textContent === 'Yes, about seven.'");
  }],
  ["both have written, so each sees the other online, writing and reading", async () => {
    for (const t of [ada, ben]) await t.until("online", "document.getElementById('peer-status').textContent === 'Online' && document.querySelectorAll('#talks .online').length === 1");
    for (const t of [ada, ben]) await t.until("read", "document.querySelector('#messages .out .note').textContent.endsWith('Read')");
    await ben.type("#body", "Shall I br");
    await ada.until("the sign of writing", "document.getElementById('peer-status').textContent === 'Writing…' && document.querySelector('#talks .last').textContent === 'Writing…'");
    await ada.shot("writing");
    await ada.until("the sign to go after a pause", "document.getElementById('peer-status').textContent === 'Online'");
    await ben.call("Input.insertText", { text: "ing" });
    await ada.until("the sign again", "document.getElementById('peer-status').textContent === 'Writing…'");
    await ben.eval("document.getElementById('body').value = ''; document.getElementById('body').oninput()");
  }],
  ["Shift+Enter starts a line, and only Enter sends", async () => {
    await ada.type("#body", "Bring:");
    await ada.enter(true);
    await ada.call("Input.insertText", { text: "bread" });
    assert.equal(await ada.count("#messages .out"), 1);
    await ada.enter();
    await ben.until("both lines", "[...document.querySelectorAll('#messages .body')].at(-1).textContent === 'Bring:\\nbread'");
  }],
  ["HTML in a message is only text", async () => {
    const attack = `<img src=x onerror="document.title='owned'"><script>document.title='owned'</script>`;
    await ada.say(attack);
    await ben.until("the message", `[...document.querySelectorAll('#messages .body')].at(-1).textContent === ${JSON.stringify(attack)}`);
    assert.equal(await ben.count("#messages img, #messages script, #talks img"), 0);
    assert.notEqual(await ben.eval("document.title"), "owned");
  }],
  ["a message that is too long can't be sent, and stays in the box", async () => {
    // 1,400 characters of three bytes each: the limit counts bytes.
    await ada.type("#body", "語".repeat(1400));
    await ada.enter();
    assert.match(await ada.text("#too-long"), /too long/);
    assert.equal(await ada.eval("document.getElementById('body').value.length"), 1400);
    await ada.eval("document.getElementById('body').value = ''; document.getElementById('body').oninput()");
  }],
  ["writing to someone who doesn't exist says so", async () => {
    await ada.type("#find-name", "nobody_here");
    await ada.enter();
    await ada.until("the conversation", "document.getElementById('peer').textContent === 'nobody_here'");
    await ada.say("Hello?");
    await ada.until("the reason", "document.querySelector('.failed .note')?.textContent === 'Not sent. Nobody here is called nobody_here.'");
    await ada.eval("history.back()");
    await ada.until("the way back", "document.getElementById('peer').textContent === 'ben'");
  }],
  ["a message written while the server is down arrives once, after it returns", async () => {
    await stopServer("SIGKILL");
    await ada.until("the notice", "document.getElementById('status').textContent.startsWith('Not connected')");
    assert.equal(await ada.text("#peer-status"), "", "still claims to know who is online");
    await ada.say("I can bring cheese too.");
    await ada.until("an outline", "document.querySelectorAll('#messages .waiting').length === 1");
    await sleep(shots ? 500 : 0);
    await ada.shot("waiting");
    await startServer();
    await ada.until("the ack", "!document.querySelector('#messages .waiting')", 20000);
    const cheese = "[...document.querySelectorAll('#messages .body')].filter((e) => e.textContent === 'I can bring cheese too.').length";
    await ben.until("the message", `${cheese} === 1`, 20000);
    await ada.ready();
    await sleep(200);
    assert.equal(await ada.eval(cheese), 1);
    assert.equal(await ben.eval(cheese), 1);
  }],
  ["reloading shows the same conversation", async () => {
    const before = await ada.texts("#messages .body");
    assert.equal(before.length, 5);
    await ada.call("Page.reload");
    await ada.until("a new page", "performance.now() < 4000 && !document.getElementById('app').hidden");
    await ada.ready();
    assert.deepEqual(await ada.texts("#messages .body"), before);
    await sleep(shots ? 500 : 0);
    await ada.shot("chat");
  }],
  ["a long history arrives whole and in order, and unread messages survive a reload", async () => {
    const post = (path) => fetch(site + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "cara", password: PASSWORD }) });
    const cookie = (await post("/register")).headers.get("set-cookie").split(";")[0];
    const ws = new WebSocket(`${site.replace("http", "ws")}/ws`, { headers: { cookie } });
    await new Promise((r) => (ws.onopen = r));
    let acks = 0;
    ws.onmessage = () => acks++;
    for (let i = 1; i <= 450; i++) ws.send(JSON.stringify({ type: "send", client_id: `c${i}`, to: "ada", body: `Note ${i}` }));
    await until("450 acks", () => acks === 450);
    const elsewhere = await Tab.open(adaProfile);
    await elsewhere.until("the count there", "document.querySelector('.count')?.textContent === '450'");
    ws.close();
    await ada.until("the count", "document.querySelector('.count')?.textContent === '450'");
    await ada.call("Page.reload");
    await ada.until("a new page", "performance.now() < 4000 && !document.getElementById('app').hidden");
    await ada.ready();
    await ada.until("the count again", "document.querySelector('.count')?.textContent === '450'");
    await ada.click("#talks a[href='#cara']");
    await ada.until("the newest", "[...document.querySelectorAll('#messages .body')].at(-1)?.textContent === 'Note 450'");
    await elsewhere.until("the count to go there too", "!document.querySelector('.count')");
    await call("Target.closeTarget", { targetId: elsewhere.targetId });
    assert.equal(await ada.count("#messages li"), 200);
    assert.ok(await ada.eval("(() => { const s = document.getElementById('scroll'); return s.scrollHeight - s.scrollTop - s.clientHeight < 5; })()"), "not scrolled to the end");
    for (let i = 0; i < 2; i++) { await ada.eval("document.getElementById('scroll').scrollTop = 0"); await ada.click("#earlier"); }
    assert.deepEqual(await ada.texts("#messages .body"), Array.from({ length: 450 }, (_, i) => `Note ${i + 1}`));
    assert.ok(!(await ada.visible("#earlier")));
  }],
  ["on a narrow screen the list and the conversation take turns", async () => {
    const phone = await Tab.open(benProfile, { width: 390, height: 760, dark: true });
    await phone.ready();
    assert.ok(await phone.visible("#talks") && !(await phone.visible("#talk")));
    await phone.click("#talks a");
    await phone.until("the conversation", "document.getElementById('talk').checkVisibility()");
    assert.ok(!(await phone.visible("#people")));
    assert.ok(await phone.eval("document.documentElement.scrollWidth <= innerWidth"), "the page scrolls sideways");
    await phone.shot("phone-dark");
    await phone.click("#back");
    await stopServer("SIGTERM");
    await phone.until("the notice beside the list", "document.getElementById('status').checkVisibility() && document.getElementById('people').checkVisibility()");
    await startServer();
    await Promise.all([ada, ben, phone].map((t) => t.until("a connection again", "document.getElementById('status').textContent === ''", 20000)));
    await phone.until("the list", "document.getElementById('people').checkVisibility()");
    // Two tabs of one person: what one sends, the other shows.
    await ben.say("See you then.");
    await phone.until("my own message from the other tab", "document.querySelector('.last')?.textContent === 'You: See you then.'");
    await call("Target.closeTarget", { targetId: phone.targetId });
    if (shots) { const p = await Tab.open(await profile(), { width: 390, height: 760 }); await sleep(1800); await p.shot("phone-door"); }
  }],
  ["logging out ends every tab, and leaves no messages or names behind", async () => {
    const other = await Tab.open(adaProfile, { address: "/#ben" });
    await other.ready();
    await ada.click("#logout");
    for (const t of [ada, other]) {
      await t.until("the door", "!document.getElementById('door').hidden");
      assert.equal(await t.count("#messages li, #talks li"), 0);
      assert.equal(await t.eval("sessionStorage.length"), 0);
      assert.ok(!(await t.eval("JSON.stringify(localStorage)")).includes("ben"));
      assert.equal(await t.eval("location.hash"), "");
    }
    assert.equal((await ada.eval("fetch('/me').then((r) => r.status)")), 401);
    await ada.account("ada", PASSWORD);
    await ada.ready();
    await ada.until("the conversations", "document.querySelectorAll('#talks li').length === 2");
    assert.equal(await ada.count(".count"), 0);
  }],
  ["a tab never carries on as someone else who logged in, and keeps what it couldn't send", async () => {
    const shared = await profile(), watcher = await Tab.open(await profile());
    await watcher.account("eve", PASSWORD, true);
    await watcher.ready();
    const first = await Tab.open(shared), second = await Tab.open(shared);
    await first.account("fay", PASSWORD, true);
    await first.ready();
    await first.eval("location.hash = 'eve'");
    await first.until("the conversation", "document.getElementById('peer').textContent === 'eve'");
    // The first tab loses the server, and Gus logs in in the second before it is back.
    await stopServer("SIGKILL");
    await first.until("the notice", "document.getElementById('status').textContent.startsWith('Not connected')");
    await first.call("Network.enable");
    await first.call("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await first.say("Fay wrote this.");
    await startServer();
    await second.account("gus", PASSWORD, true);
    await second.ready();
    await first.call("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await first.until("the door", "!document.getElementById('door').hidden", 40000);
    assert.equal(await first.text("#account-error"), "You were logged out before a message was sent. Log in as fay in this tab to send it.");
    await watcher.until("a connection again", "document.getElementById('status').textContent === ''", 40000);
    assert.equal(await watcher.count("#talks li"), 0, "the message went out under another name");
    // Logging in over Gus's session ends it, in his tab too.
    await first.account("fay", PASSWORD);
    await first.ready();
    await watcher.until("the message", "document.querySelector('#talks strong')?.textContent === 'fay' && document.querySelector('#talks .last').textContent === 'Fay wrote this.'");
    await second.until("the door", "!document.getElementById('door').hidden");
    for (const t of [first, second, watcher]) { assert.deepEqual(t.problems, []); await call("Target.closeTarget", { targetId: t.targetId }); tabs.delete(t.session); }
    await ada.ready();
  }],
  ["someone whose last tab closes is shown offline", async () => {
    await ada.click("#talks a[href='#ben']");
    await ada.until("online", "document.getElementById('peer-status').textContent === 'Online'");
    await call("Target.closeTarget", { targetId: ben.targetId });
    await ada.until("offline", "document.getElementById('peer-status').textContent === 'Offline' && !document.querySelector('#talks .online')");
  }],
  ["the page may run WebAssembly, and still turns no text into code", async () => {
    // Chrome lets its debugger past the page's policy unless told not to.
    const run = async (expression) => (await ada.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, allowUnsafeEvalBlockedByCSP: false })).result.value;
    assert.equal(await run("WebAssembly.instantiate(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)).then(() => 'ran', String)"), "ran");
    assert.equal(await run("try { new Function('return 1')() } catch (e) { e.name }"), "EvalError");
  }],
  ["nothing went wrong unseen", async () => {
    for (const t of tabs.values()) assert.deepEqual(t.problems, []);
    const res = await fetch(site);
    assert.match(res.headers.get("content-security-policy"), /script-src 'self'/);
    assert.equal((await fetch(`${site}/chat.db`)).status, 404);
  }],
];

let failed = null;
try {
  await startServer();
  for (const [name, check] of checks) {
    const from = Date.now();
    try { await check(); console.log(`ok    ${name} (${Date.now() - from} ms)`); }
    catch (e) { failed = e; console.log(`FAIL  ${name}\n${e.stack}`); await ada?.shot("failed-ada"); await ben?.shot("failed-ben"); break; }
  }
} finally {
  if (server?.exitCode === null) await stopServer("SIGTERM");
  chrome.removeAllListeners("exit");
  const closed = new Promise((r) => chrome.once("exit", r));
  await call("Browser.close");
  await closed;
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failed ? "stopped at the first failure" : `all ${checks.length} passed`);
process.exit(failed ? 1 : 0);
