// Drives the real page in Chrome, against a server and a database of its own.
// Needs Node 22 and Chrome, and no packages.
//   blood build && node browser/run.mjs [front|account|chat|email]
// It plays four stories side by side, or the one that is named: "front" is what visitors see, "account" and "chat" are
// on a server that sends no email, and "email" on one that does.
// ONLY=words plays only the checks with these words in their names. CHROME names another Chrome. SHOTS=dir also saves screenshots there.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mailbox, linkOf } from "../conformance/mailbox.mjs";
import { Google, ID, SECRET } from "../conformance/google.mjs";
import { fromPassword, fromRecoveryKey, prepare } from "../web/keys.js";

if (typeof WebSocket === "undefined") { console.error(`This needs Node 22 or later. This is Node ${process.version}.`); process.exit(2); }

const part = process.argv[2];
if (!part) {
  const codes = await Promise.all(["front", "account", "chat", "email"].map((story) => new Promise((done) => spawn(process.execPath, [import.meta.filename, story], { stdio: "inherit" }).once("exit", done))));
  process.exit(codes.some((c) => c !== 0) ? 1 : 0);
}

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
const google = await Google.open();
writeFileSync(join(work, "google-secret"), `${SECRET}\n`);
const mailbox = await Mailbox.open(), SMTP_PASSWORD = "abcd efgh ijkl mnop";
writeFileSync(join(work, "smtp-password"), `${SMTP_PASSWORD}\n`);
let server, serverLog = "";
async function startServer(email = part === "email", more = {}) {
  const settings = email ? { SMTP_PORT: mailbox.port, SMTP_USER: "chat@example.com", SMTP_PASSWORD_FILE: join(work, "smtp-password"), GOOGLE_PORT: google.port, GOOGLE_ID: ID, GOOGLE_SECRET_FILE: join(work, "google-secret") } : {};
  server = spawn(join(root, "blood_chat"), { cwd: root, stdio: ["ignore", "inherit", "pipe"], env: { ...process.env, PORT: port, DATABASE: join(work, "chat.db"), ...settings, ...more } });
  server.stderr.on("data", (d) => { serverLog += d; });
  await until("the server", () => fetch(`${site}/healthz`).then((r) => r.ok, () => false));
}
async function stopServer(signal) {
  const gone = new Promise((r) => server.once("exit", r));
  server.kill(signal);
  await gone;
}

// Chrome, over its debugging protocol.

// Without a screen Chrome says that there is no mouse, and shows nothing that waits for one.
const MOUSE = "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4";
const chrome = spawn(process.env.CHROME ?? "google-chrome", ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${join(work, "chrome")}`, "--no-first-run", "--disable-gpu", MOUSE, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
process.on("exit", () => chrome.kill());
// Stopped from outside, it would leave Chrome behind.
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1));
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
  return new Promise((done, fail) => {
    waiting.set(++calls, { done, fail });
    cdp.send(JSON.stringify({ id: calls, method, params, sessionId }));
    // A question to a page that is just being replaced can stay without an answer.
    setTimeout(() => fail(new Error(`Chrome didn't answer: ${method} ${JSON.stringify(params).slice(0, 200)}`)), 20_000).unref();
  });
}

let addresses = 0;
/** One browser tab. Tabs share a login only when they share a `profile`. */
class Tab {
  static async open(profile, { width = 1100, height = 720, dark = false, still = false, address = "/#log-in", before } = {}) {
    const t = new Tab();
    t.problems = [];
    const { targetId } = await call("Target.createTarget", { url: "about:blank", browserContextId: profile });
    t.targetId = targetId;
    t.session = (await call("Target.attachToTarget", { targetId, flatten: true })).sessionId;
    tabs.set(t.session, t);
    for (const d of ["Page", "Runtime", "Log", "Network"]) await t.call(`${d}.enable`);
    // Each tab seems to come from another address, or the whole run would share the limits of one.
    await t.call("Network.setExtraHTTPHeaders", { headers: { "X-Forwarded-For": `10.0.0.${++addresses}` } });
    await t.call("Emulation.setFocusEmulationEnabled", { enabled: true });
    await t.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await t.call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: dark ? "dark" : "light" }, { name: "prefers-reduced-motion", value: still ? "reduce" : "no-preference" }] });
    // Nobody really goes to Google: whoever tries is that `person` there, and comes straight back. Without one, they say no.
    await t.call("Fetch.enable", { patterns: [{ urlPattern: "https://accounts.google.com/*" }] });
    if (before) await t.call("Page.addScriptToEvaluateOnNewDocument", { source: before });
    await t.call("Page.navigate", { url: site + address });
    await t.until("the page", "['door', 'app'].some((id) => document.getElementById(id)?.hidden === false)");
    return t;
  }
  call(method, params) { return call(method, params, this.session); }
  event({ method, params }) {
    if (method === "Runtime.exceptionThrown") this.problems.push(params.exceptionDetails.exception?.description ?? params.exceptionDetails.text);
    // Failed requests are part of some tests; anything else in the log, such as a blocked script, is a fault.
    if (method === "Log.entryAdded" && params.entry.level === "error" && params.entry.source !== "network") this.problems.push(params.entry.text);
    if (method === "Fetch.requestPaused") {
      this.visits = (this.visits ?? 0) + 1;
      const back = this.person ? google.agree(params.request.url, this.person) : Google.refuse(params.request.url);
      this.call("Fetch.fulfillRequest", { requestId: params.requestId, responseCode: 302, responseHeaders: [{ name: "Location", value: String(back) }] });
    }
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
    // Chrome decides what lies under the mouse from the last picture it drew. So it is scrolled to, and pressed once
    // it has been drawn where it is: something above it may still have grown.
    const at = await this.eval(`(async () => {
      const e = document.querySelector(${JSON.stringify(selector)}), drawn = () => Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), new Promise((r) => setTimeout(r, 200))]);
      for (let tries = 0, before; ; tries++) {
        e.scrollIntoView({ block: "nearest" });
        const { x, y, width, height } = e.getBoundingClientRect(), at = { x: x + width / 2, y: y + height / 2 };
        if (tries === 10 || (before?.x === at.x && before.y === at.y)) return at;
        before = at;
        await drawn();
      }
    })()`);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await this.call("Input.dispatchMouseEvent", { type, ...at, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
  }
  /** Presses a key that writes nothing. */
  async key(key, shift = false) {
    const code = { Tab: 9, Escape: 27, ArrowUp: 38, ArrowDown: 40 }[key];
    for (const type of ["keyDown", "keyUp"]) await this.call("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code, modifiers: shift ? 8 : 0 });
  }
  /** Sends something past the page, to get to where a check begins. */
  tell(message) { return this.eval(`sockets.at(-1).send(JSON.stringify({ client_id: crypto.randomUUID(), ...${JSON.stringify(message)} }))`); }
  /** What stands in the middle of a conversation about its members. */
  changes() { return this.texts("#messages .change .what"); }
  tells(text) { return this.until(`"${text}"`, `[...document.querySelectorAll("#messages .change .what")].at(-1)?.innerText === ${JSON.stringify(text)}`); }
  row(text) { return this.until(`a row with "${text}"`, `[...document.querySelectorAll("#talks a")].some((a) => a.innerText.includes(${JSON.stringify(text)}))`); }
  /** Waits for the message with this number to say `text`. */
  says(n, text) { return this.until(`message ${n} to say "${text}"`, `document.querySelector('#messages li[data-n="${n}"]:not(.waiting) .body')?.textContent === ${JSON.stringify(text)}`); }
  quotes(n, text) { return this.until(`message ${n} to quote "${text}"`, `document.querySelector('#messages li[data-n="${n}"] .quote span')?.textContent === ${JSON.stringify(text)}`); }
  /** Chooses "edit", "delete" or "hide" in the menu of a message. */
  async act(n, what) {
    await this.click(`#messages li[data-n="${n}"] .more`);
    await this.until("the menu", "document.getElementById('actions').checkVisibility()");
    await this.click(`#act-${what}`);
  }
  async edit(n, text) { await this.act(n, "edit"); await this.eval("document.getElementById('body').select()"); await this.call("Input.insertText", { text }); await this.enter(); }
  async cut(offline) {
    if (offline) await this.eval("new Promise((done) => { const line = sockets.find((s) => s.readyState === 1); line.addEventListener('close', () => done()); line.close(); })");
    await this.call("Network.emulateNetworkConditions", { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    if (offline) await this.until("the notice", "document.getElementById('status').textContent.startsWith('Not connected')");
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
  /** Presses something in the menu behind the person's own circle. */
  async menu(id) { await this.click("#self"); await this.click(`#${id}`); }
  /** Opens one part of the account window. */
  async part(name) { await this.click(`#settings [data-part=${name}] > summary`); await this.until(`${name} to open`, `document.querySelector("#settings [data-part=${name}]").open`); }
  /** The recovery key on the screen, once it is confirmed the way a person would. */
  async saveKey() {
    await this.until("the recovery key", "document.getElementById('recovery').open");
    if ((await this.text("#recovery-show")) === "Show the key") await this.click("#recovery-show");
    const key = (await this.texts("#recovery-text span")).join("-");
    recoveryKeys.push(key);
    await this.type("#last-group", key.slice(-4).toLowerCase());
    await this.click("#recovery-done");
    return key;
  }
  async signUp(name, password = PASSWORD, email = "") {
    await this.click("#switch");
    if (email) await this.type("#email", email);
    await this.account(name, password);
    const key = await this.saveKey();
    if (email) await this.error("inbox-text", `an email to ${email.toLowerCase()}`);
    else await this.ready();
    return key;
  }
  /** The account key this browser keeps for `name`, in hex, or null. */
  accountKey(name) { return this.eval(`import("/keys.js").then((k) => k.kept(${JSON.stringify(name)})).then((k) => k && [...k.key].map((b) => b.toString(16).padStart(2, "0")).join(""))`); }
  /** Has the page's requests to `path` answered with what `change`, the text of a function, makes of the true answer. */
  lie(path, change) {
    return this.eval(`{ const honest = window.honest ??= window.fetch; window.asked = []; window.fetch = async (to, how) => { asked.push(to); const r = await honest(to, how); return to === ${JSON.stringify(path)} && r.ok ? Response.json((${change})(await r.json()), { status: r.status }) : r; }; }`);
  }
  error(id, words) { return this.until(`"${words}"`, `document.getElementById('${id}').textContent.includes(${JSON.stringify(words)})`); }
  ready() { return this.until("the history", "!document.getElementById('app').hidden && document.getElementById('status').textContent === '' && document.getElementById('messages').ariaBusy !== 'true'"); }
  size([width, height]) { return this.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }); }
  /** Once the card has finished growing. Until then nothing in it can be pressed. */
  still() { return this.until("the card to stand still", "!document.activeViewTransition"); }
  /** That nothing sticks out sideways, and everything to press is big enough for a finger. */
  async fits(what) {
    // A button is a little smaller while it is pressed, and for a moment after.
    await this.until("no button to be pressed", "!document.getAnimations().some((a) => a.transitionProperty === 'transform' && a.effect.target.matches('button'))");
    assert.ok(await this.eval("document.documentElement.scrollWidth <= innerWidth"), `${what}: the page scrolls sideways`);
    assert.deepEqual(await this.eval(`[...document.querySelectorAll("button, a, input, textarea, summary")].filter((e) => e.checkVisibility()).filter((e) => { const r = e.getBoundingClientRect(); return r.width < 24 || r.height < 24 || r.left < 0 || r.right > innerWidth; }).map((e) => e.id || e.outerHTML.slice(0, 80))`), [], `${what}: too small, or over the edge`);
  }
  async close() {
    assert.deepEqual(this.problems, []);
    await call("Target.closeTarget", { targetId: this.targetId });
    tabs.delete(this.session);
  }
  async shot(name) {
    if (!shots) return;
    const { data } = await this.call("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(shots, `${name}.png`), Buffer.from(data, "base64"));
  }
}
/** A small phone, a phone, a tablet, and a phone on its side. */
const SIZES = [[320, 568], [390, 760], [768, 1024], [844, 390]];
const profile = async () => (await call("Target.createBrowserContext")).browserContextId;

// The checks. Each builds on the ones before it, as one story, except those that run together.
const together = (...checks) => [checks];

/** Lets a check close the page's connection, and see what the page sent. */
const WATCHED = "{ window.sockets = []; window.said = []; const Honest = WebSocket; window.WebSocket = class extends Honest { constructor(...a) { super(...a); sockets.push(this); } send(m) { said.push(JSON.parse(m)); super.send(m); } }; }";
/** Two people who have both written, with their conversation open. Theirs are the messages 1 and 2. */
async function couple(one, two, options) {
  const [a, b] = await Promise.all([one, two].map(async (name) => { const t = await Tab.open(await profile(), { before: WATCHED, ...options }); await t.signUp(name); return t; }));
  await a.eval(`location.hash = "${two}"`);
  await a.say("Hello");
  await b.eval(`location.hash = "${one}"`);
  await b.says(1, "Hello");
  await b.say("Hello yourself");
  await a.says(2, "Hello yourself");
  return [a, b];
}

/** People who are all in a group of the first one, which is open for all of them. The first event is number 1, and adding them the next ones. */
async function company(names, options) {
  const all = await Promise.all(names.map(async (name) => { const t = await Tab.open(await profile(), { before: WATCHED, ...options }); await t.signUp(name); return t; })), [first, ...others] = all;
  for (const [i, t] of others.entries()) {
    await first.tell({ type: "send", to: names[i + 1], body: "Hello" });
    await t.row(names[0]);
    await t.tell({ type: "send", to: names[0], body: "Hello yourself" });
    await first.row("Hello yourself");
  }
  await first.tell({ type: "create", name: "Trip" });
  await first.row("Trip");
  const id = await first.eval(`document.querySelector('#talks a[href^="#group-"]').hash.split("-")[1]`);
  for (const [i, t] of others.entries()) {
    await first.tell({ type: "add", conversation: Number(id), user: names[i + 1] });
    await t.row("Trip");
  }
  for (const t of all) { await t.eval(`location.hash = "group-${id}"`); await t.until("the group", `document.getElementById('peer').innerText === 'Trip' && document.getElementById('peer-status').innerText === '${names.length} people'`); }
  return { id: Number(id), all };
}

const PASSWORD = "correct horse battery", NEW_PASSWORD = "staple of another kind";
/** Every recovery key and account key of the run, and every link, to look for in the database at the end. */
const recoveryKeys = [], accountKeys = [], links = [];
let ada, ben, adaProfile, benProfile;
/** Looks for bytes in the database and its log, and with `either` for hex as it is or as the bytes it stands for. */
function databaseSearch() {
  const files = ["chat.db", "chat.db-wal"].map((f) => join(work, f)).filter(existsSync).map((f) => readFileSync(f));
  const found = (bytes) => files.some((f) => f.includes(bytes));
  found.either = (hex) => found(hex) || found(Buffer.from(hex, "hex"));
  return found;
}
const wasmUrl = `data:application/wasm;base64,${readFileSync(join(root, "web/argon2id.wasm")).toString("base64")}`;
const frontChecks = [
  ...together(
  ["the front page leads to the form and back", async () => {
    const t = await Tab.open(await profile(), { address: "/" });
    const front = "document.getElementById('try').checkVisibility() && !document.getElementById('account').checkVisibility()";
    const form = "document.getElementById('account').checkVisibility() && !document.getElementById('try').checkVisibility()";
    assert.ok(await t.eval(front));
    assert.ok(!(await t.eval("performance.getEntriesByType('resource').some((r) => /argon2id|common-passwords/.test(r.name))")), "a visitor loads what only the form needs");
    await sleep(shots ? 1800 : 0);
    await t.shot("front");
    await t.click("#login-open");
    await t.until("the form", `${form} && document.activeElement.id === 'username'`);
    assert.equal(await t.eval("location.hash"), "#log-in");
    await t.eval("history.back()");
    await t.until("the front page", `location.hash === '' && ${front}`);
    await t.eval("history.forward()");
    await t.until("the form again", `location.hash === '#log-in' && ${form}`);
    await t.call("Page.reload");
    await t.until("a new page with the form", `performance.now() < 4000 && ${form}`);
    await t.click("#home");
    await t.until("the front page from its name", `location.hash === '' && ${front}`);
    await t.still();
    // Whoever wanted to sign up, and changed their mind, asks for the login now.
    await t.click("#login-open");
    await t.until("the form once more", form);
    await t.still();
    await t.click("#switch");
    assert.equal(await t.text("#entry-title"), "Create your account");
    await t.click("#home");
    await t.until("the front page once more", front);
    await t.still();
    await t.click("#login-open");
    await t.until("the form at last", form);
    assert.equal(await t.text("#entry-title"), "Welcome back");
    await t.close();
  }],
  ["nothing sticks out sideways, on any screen", async () => {
    for (const dark of [false, true]) {
      const t = await Tab.open(await profile(), { address: "/", dark });
      await sleep(shots ? 1800 : 0);
      const all = async (what) => {
        for (const size of [...SIZES, [1280, 800]]) { await t.size(size); await t.fits(`${what} at ${size}`); await t.shot(`${what}-${size.join("x")}${dark ? "-dark" : ""}`); }
      };
      await all("front");
      if (shots) for (const size of [[390, 3100], [1280, 2750]]) { await t.size(size); await sleep(100); await t.shot(`whole-${size[0]}${dark ? "-dark" : ""}`); }
      await t.click("#login-open");
      await t.until("the form", "document.getElementById('account').checkVisibility()");
      await t.still();
      await all("form");
      await t.click("#switch");
      await all("form-new");
      await t.close();
    }
  }],
  ["ada answers and the demos work", async () => {
    const long = "o".repeat(120), html = "<img src=x onerror=alert(1)>";
    const said = (t, side) => t.eval(`[...document.querySelectorAll("#talk0 .${side}:not(.writing)")].map((e) => e.lastChild.textContent)`);
    const play = async (size, name) => {
      const t = await Tab.open(await profile(), { ...size, address: "/" });
      await t.until("ada", "[...document.querySelectorAll('#talk0 li:not(.writing)')].map((e) => e.lastChild.textContent).join() === 'Is this thing on?,It is. Now you.'");
      assert.ok(await t.eval("document.querySelector('#to-ada .send').disabled"));
      await t.type("#line", "  ");
      await t.enter();
      assert.equal((await said(t, "out")).length, 1, "sent nothing");
      await t.eval("document.getElementById('line').value = ''");
      await t.type("#line", "hello");
      assert.ok(!(await t.eval("document.querySelector('#to-ada .send').disabled")));
      await t.click("#to-ada .send");
      await t.until("the answer", "document.querySelector('#talk0 .in:last-child:not(.writing)')?.lastChild.textContent === 'Hello! Watch the lines when you write.'");
      await t.shot(`ada-${name}`);
      for (const words of ["one", "two?", html, long, "five"]) { await t.type("#line", words); await t.enter(); }
      assert.deepEqual((await said(t, "out")).slice(2), ["one", "two?", html, long, "five"], "what is written has to be there at once");
      await t.until("five answers", "document.querySelectorAll('#talk0 .in:not(.writing)').length === 7", 20_000);
      assert.deepEqual((await said(t, "in")).slice(2), ["Got it. That went all the way round.", "Good question. Ask me when I’m real.", "Your turn again.", "Red out, blue back. Every time.", "I only know a few sentences, but I’m quick."]);
      assert.equal(await t.count("#talk0 img"), 0);
      assert.ok(await t.eval("[...document.querySelectorAll('#talk0 li')].every((e) => e.scrollWidth <= e.clientWidth)"), "text runs out of its bubble");
      const inside = (which) => t.eval(`(() => { const list = document.getElementById("talk0").getBoundingClientRect(), li = document.querySelector("#talk0 li:${which}-child").getBoundingClientRect(); return li.top >= list.top && li.bottom <= list.bottom; })()`);
      assert.ok(await inside("last"), "the newest message isn't seen");
      await t.eval("document.getElementById('talk0').scrollTop = 0");
      assert.ok(await inside("first"), "the oldest message is out of reach");
      await t.fits(`ada, ${name}`);
      assert.deepEqual(await t.eval("[...document.querySelectorAll('#talk0 li, #away li, #five li')].map((e) => e.querySelector('.sr')?.textContent)").then((all) => [...new Set(all)]), ["You: ", "ada: ", "tunde: ", "someone_new: "]);
      // What is written without a connection waits for it.
      await t.click("#more");
      await t.until("a message", "document.querySelectorAll('#away .out').length === 2 && !document.querySelector('#away .waiting')");
      const place = () => t.eval("(({ left, top }) => [left, top + scrollY])(document.getElementById('more').getBoundingClientRect())"), before = await place();
      await t.click("#cut");
      assert.ok(await t.visible("#offline"));
      await t.click("#more"); await t.click("#more");
      assert.deepEqual(await place(), before, "the button moved away from under the finger");
      await sleep(500);
      assert.equal(await t.count("#away .waiting"), 2);
      await t.shot(`away-${name}`);
      await t.click("#cut");
      await t.until("both to go", "!document.querySelector('#away .waiting')");
      assert.ok(!(await t.visible("#offline")));
      // A stranger has five messages.
      assert.deepEqual([await t.count("#five .in"), await t.text("#tries")], [3, "2 messages left"]);
      await t.click("#again");
      assert.equal(await t.text("#tries"), "1 message left");
      await t.click("#again");
      assert.deepEqual([await t.count("#five .in"), await t.text("#tries"), await t.eval("document.getElementById('again').disabled")], [5, "They have to wait for you", true]);
      await t.shot(`five-${name}`);
      const focus = () => t.eval("document.activeElement.id || document.activeElement.closest('li, .card')?.textContent.trim().slice(0, 18)");
      assert.equal(await focus(), "answer", "the focus is lost with the button");
      await t.click("#answer");
      assert.equal(await focus(), "five-talk");
      assert.equal(await t.text("#tries"), "You can both write freely");
      assert.equal(await t.count("#where li"), 3);
      await t.click("#where li:nth-child(2) button");
      await t.until("one less", "document.querySelectorAll('#where li').length === 2");
      assert.equal(await focus(), "Firefox on Windows");
      await t.click("#where button");
      await t.until("one more less", "document.querySelectorAll('#where li').length === 1");
      assert.equal(await focus(), "where");
      await t.fits(`the demos, ${name}`);
      await t.eval("document.getElementById('story').scrollIntoView()");
      await t.shot(`story-${name}`);
      assert.ok(await t.visible("#story") && !(await t.visible("#not-open")) && !(await t.visible("#source")));
      await t.close();
    };
    await Promise.all([play({ width: 360, height: 760 }, "phone"), play({}, "computer")]);
  }],
  ["small things around the login", async () => {
    const form = "document.getElementById('account').checkVisibility()", front = "document.getElementById('try').checkVisibility()";
    // Two quick presses are one.
    const t = await Tab.open(await profile(), { address: "/" });
    await t.eval("document.getElementById('login-open').click(); document.getElementById('login-open').click()");
    await t.until("the form", form);
    await t.eval("history.back()");
    await t.until("the front page", front);
    // A link has the form behind it, also after Back.
    await t.eval("location.hash = 'device=0000'");
    await t.until("the link and the form", `document.getElementById('link').open && ${form}`);
    await t.still();
    await t.eval("history.back()");
    await sleep(300);
    assert.deepEqual([await t.eval(form), await t.eval("location.hash")], [true, "#log-in"], "the front page is behind a link");
    await t.close();
    // Text twice as large still fits on a phone.
    const large = await Tab.open(await profile(), { address: "/", width: 390, height: 760 });
    await large.eval("document.documentElement.style.fontSize = '200%'");
    await large.fits("the front page with large text");
    await large.shot("phone-large-text");
    await large.click("#login-open");
    await large.until("the form", form);
    await large.still();
    await large.fits("the form with large text");
    await large.click("#switch");
    await large.type("#username", "largo");
    // Its middle is under the eye by now.
    await large.eval("document.getElementById('password').focus()");
    await large.call("Input.insertText", { text: PASSWORD });
    await large.enter();
    await large.until("the recovery key", "document.getElementById('recovery').open");
    await large.shot("phone-large-text-key");
    assert.ok(await large.eval("document.getElementById('recovery').scrollWidth <= document.getElementById('recovery').clientWidth"), "the recovery key sticks out of its window with large text");
    await large.close();
  }],
  ["whoever writes to ada at once isn't interrupted", async () => {
    const t = await Tab.open(await profile(), { address: "/" });
    await t.type("#line", "hello");
    await t.enter();
    await t.until("the answer", "document.querySelectorAll('#talk0 .in:not(.writing)').length === 1");
    await sleep(1200);
    assert.deepEqual(await t.eval("[...document.querySelectorAll('#talk0 li')].map((e) => e.lastChild.textContent)"), ["hello", "Hello! Watch the lines when you write."]);
    await t.close();
  }],
  ["a server that never says what it offers doesn't keep the page blank", async () => {
    // Without a limit the page would never open. The time is the page's own, or a busy computer would count too.
    const t = await Tab.open(await profile(), { address: "/", before: `{ const honest = window.fetch; window.fetch = (to, how) => { if (to !== "/ways") return honest(to, how); const from = performance.now(); return new Promise((_, fail) => how?.signal?.addEventListener("abort", () => { window.waited = performance.now() - from; fail(how.signal.reason); })); }; }` });
    assert.ok(await t.eval("waited") < 4_500);
    await t.click("#login-open");
    await t.until("the form", "document.getElementById('account').checkVisibility()");
    assert.ok(!(await t.visible("#google")) && await t.visible("#switch"));
    await t.close();
  }],
  ["nothing goes on behind the form, and ada has answered when someone comes back", async () => {
    const t = await Tab.open(await profile(), { address: "/" });
    await t.until("ada", "document.querySelectorAll('#talk0 .in:not(.writing)').length === 1");
    await t.type("#line", "Still there?");
    await t.enter();
    await t.until("the pulse", "document.getElementById('loop').getAnimations({ subtree: true }).length > 0");
    await t.click("#login-open");
    await t.until("the form", "document.getElementById('account').checkVisibility()");
    await t.still();
    assert.equal(await t.eval("document.getAnimations().length"), 0, "something still moves");
    await t.click("#home");
    await t.until("the front page", "document.getElementById('try').checkVisibility()");
    assert.equal(await t.eval("document.querySelector('#talk0 li:last-child').lastChild.textContent"), "Good question. Ask me when I’m real.");
    assert.ok(await t.eval("(() => { const list = document.getElementById('talk0'); return list.scrollHeight - list.scrollTop - list.clientHeight < 2; })()"), "the answer is out of sight");
    await t.close();
  }],
  ),
  ["a tab that comes back without its login says what waits in it, and a server that doesn't answer gets no front page", async () => {
    const mine = await profile(), t = await Tab.open(mine), error = "document.getElementById('account-error').textContent";
    const go = async (address) => { await t.call("Page.navigate", { url: address }); };
    await t.signUp("mia");
    await t.eval("location.hash = 'mia'");
    await t.until("the conversation", "document.getElementById('composer').checkVisibility()");
    // The phone throws the tab away while a message waits, and the session ends before it is opened again.
    await stopServer("SIGKILL");
    await t.until("the notice", "document.getElementById('status').textContent.startsWith('Not connected')");
    await t.say("Written in the tunnel");
    await go("about:blank");
    await call("Storage.clearCookies", { browserContextId: mine });
    await startServer();
    await go(`${site}/`);
    await t.until("the form", "document.getElementById('account').checkVisibility()");
    assert.equal(await t.eval(error), "You were logged out before a message was sent. Log in as mia in this tab to send it.");
    assert.equal(await t.eval("location.hash"), "#log-in");
    await t.account("mia", PASSWORD);
    await t.ready();
    await t.until("the message to go", "!sessionStorage['outbox:mia'] || sessionStorage['outbox:mia'] === '[]'");
    await t.close();
    for (const answer of ["Promise.reject(new TypeError())", "Promise.resolve(new Response('', { status: 503 }))"]) {
      const u = await Tab.open(await profile(), { address: "/", before: `{ const honest = window.fetch; window.fetch = (to, how) => to === "/me" ? ${answer} : honest(to, how); }` });
      assert.ok(await u.visible("#account"), "the front page, as if they had no login");
      assert.equal(await u.eval(error), "Can’t reach the server. Check your connection and try again.");
      await u.close();
    }
  }],
  ["a browser without storage shows the front page as well", async () => {
    const t = await Tab.open(await profile(), { address: "/", before: "Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('switched off', 'SecurityError'); } });" });
    assert.ok(await t.visible("#try"));
    await t.close();
  }],
  ["a login that is answered while the front page is on its way leads to the chat alone", async () => {
    const t = await Tab.open(await profile());
    // The browser takes its time to begin, until the chat is there.
    await t.eval(`{ const honest = document.startViewTransition.bind(document); document.startViewTransition = (change) => honest(async () => { while (document.getElementById("app").hidden) await new Promise((r) => setTimeout(r, 10)); window.late = true; await change(); }); }`);
    await t.type("#username", "mia");
    await t.type("#password", PASSWORD);
    await t.eval("document.getElementById('enter').click(); document.getElementById('home').click()");
    await t.until("the late change", "window.late && !document.activeViewTransition");
    assert.deepEqual([await t.visible("#app"), await t.visible("#door")], [true, false]);
    await t.close();
  }],
  ["nothing moves for whoever asked for that", async () => {
    const watch = "window.moved = []; setInterval(() => { for (const a of document.getAnimations()) moved.push(a.effect.target?.id || a.effect.target?.className || String(a)); }, 10);";
    const t = await Tab.open(await profile(), { address: "/", still: true, before: watch });
    await t.until("ada", "document.querySelectorAll('#talk0 .in:not(.writing)').length === 1");
    await t.type("#line", "hello");
    await t.enter();
    await t.until("the answer", "document.querySelectorAll('#talk0 .in:not(.writing)').length === 2");
    for (const id of ["cut", "more", "cut", "again", "answer"]) await t.click(`#${id}`);
    await t.click("#where button");
    await t.click("#login-open");
    await t.until("the form", "document.getElementById('account').checkVisibility()");
    await t.click("#password-show");
    await sleep(300);
    assert.deepEqual(await t.eval("moved"), []);
    await t.close();
  }],
  ["a shared link has a picture", async () => {
    await stopServer("SIGTERM");
    await startServer(false, { ORIGIN: site });
    const page = await (await fetch(site)).text();
    const said = Object.fromEntries([...page.matchAll(/<meta (?:property|name)="((?:og|twitter):[a-z:]+)" content="([^"]*)">/g)].map((m) => [m[1], m[2]]));
    assert.deepEqual(said, { "og:type": "website", "og:url": `${site}/`, "og:title": "Blood chat", "og:description": "Write to someone. Hear back.", "og:image": `${site}/share.png`, "og:image:width": "1200", "og:image:height": "630", "twitter:card": "summary_large_image" });
    assert.ok(!page.includes("{origin}"));
    const res = await fetch(said["og:image"]), png = Buffer.from(await res.arrayBuffer());
    assert.equal(res.headers.get("content-type"), "image/png");
    assert.deepEqual([png.toString("latin1", 1, 4), png.readUInt32BE(16), png.readUInt32BE(20)], ["PNG", 1200, 630]);
    assert.ok(png.length < 300_000, `${png.length} bytes`);
  }],
  ["nothing went wrong unseen on the front page", nothingUnseen],
];
const accountChecks = [
  ...together(
  ["no account is made until the person shows that they have the recovery key", async () => {
    const hal = await profile(), t = await Tab.open(hal);
    await t.account("hal", "short", true);
    await t.error("account-error", "at least 8");
    await t.type("#password", " but longer now");
    await t.click("#enter");
    await t.until("the recovery key", "document.getElementById('recovery').open");
    assert.deepEqual(new Set(await t.texts("#recovery-text span")), new Set(["••••"]), "the key is seen before anyone asks");
    await t.shot("recovery-key-covered");
    await t.click("#recovery-show");
    await t.shot("recovery-key");
    const first = await t.text("#recovery-text"), key = (await t.texts("#recovery-text span")).join("-");
    assert.match(key, /^(\w{4}-){7}\w{4}$/);
    await call("Browser.setDownloadBehavior", { behavior: "allow", browserContextId: hal, downloadPath: join(work, "hal") });
    await t.click("#save-file");
    const file = join(work, "hal", "blood-chat-recovery-key-hal.txt");
    await until("the file", () => existsSync(file));
    assert.ok(readFileSync(file, "utf8").includes(`Username: hal\nRecovery key: ${key}\n`));
    await t.type("#last-group", "UUUU");
    await t.click("#recovery-done");
    await t.error("recovery-error", "last 4");
    await t.click("#recovery-cancel");
    await t.until("the form again", "!document.getElementById('recovery').open && !document.getElementById('enter').disabled");
    assert.equal(await t.eval("fetch('/me').then((r) => r.status)"), 401);
    assert.equal(await t.eval("fetch('/register/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{\"username\":\"hal\"}' }).then((r) => r.status)"), 204, "the name was taken all the same");
    assert.equal(await t.text("#recovery-text"), "", "the key stayed in the page");
    await t.click("#enter");
    await t.until("another key", "document.getElementById('recovery').open");
    assert.ok((await t.text("#recovery-text")).includes("••••"), "the next key isn't covered");
    await t.click("#recovery-show");
    assert.notEqual(await t.text("#recovery-text"), first);
    await t.saveKey();
    await t.ready();
    await t.close();
  }],
  ["a password can be seen while it is typed, and is covered once it is sent", async () => {
    const t = await Tab.open(await profile(), { width: 390, height: 760 });
    const kind = () => t.eval("document.getElementById('password').type");
    await t.type("#username", "nobody_here");
    await t.type("#password", PASSWORD);
    assert.equal(await kind(), "password");
    await t.click("#password-show");
    assert.deepEqual([await kind(), await t.text("#password-show"), await t.eval("document.activeElement.id")], ["text", "Hide", "password"]);
    await t.shot("phone-password-seen");
    await t.click("#password-show");
    assert.deepEqual([await kind(), await t.text("#password-show")], ["password", "Show"]);
    await t.click("#password-show");
    await t.click("#enter");
    await t.error("account-error", "match");
    assert.equal(await kind(), "password", "the password stayed on the screen");
    assert.equal(await t.eval("[...document.querySelectorAll('input')].filter((i) => i.autocomplete.endsWith('-password') && !document.getElementById(`${i.id}-show`)).length"), 0, "a password field without the button");
    await t.close();
  }],
  ["the menu opens and closes as people expect", async () => {
    const t = await Tab.open(await profile(), { width: 390, height: 760 });
    await t.signUp("max");
    const open = () => t.visible("#menu"), focus = () => t.eval("document.activeElement.id"), shut = () => t.until("the menu to close", "!document.getElementById('menu').checkVisibility()");
    const press = async (key, code, text) => { for (const type of ["keyDown", "keyUp"]) await t.call("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code, text: type === "keyDown" ? text : undefined }); };
    assert.ok(!(await open()));
    await t.click("#self");
    assert.deepEqual([await open(), await t.eval("document.getElementById('self').ariaExpanded"), await t.text("#menu p")], [true, "true", "Logged in as max"]);
    await t.fits("the menu");
    await t.shot("phone-menu");
    await t.click("#self");
    await shut();
    await t.click("#self");
    await t.click("#people h1");
    await shut();
    // The same with the keyboard.
    await t.eval("document.getElementById('self').focus()");
    await press("Enter", 13, "\r");
    assert.ok(await open());
    await press("Tab", 9);
    assert.equal(await focus(), "settings-open");
    await press("Escape", 27);
    await shut();
    assert.deepEqual([await focus(), await t.eval("document.getElementById('self').ariaExpanded")], ["self", "false"]);
    await press("Tab", 9);
    assert.equal(await focus(), "find-name", "Tab goes through what is closed");
    // Escape works wherever the focus is.
    await t.click("#self");
    await t.click("#me");
    await press("Escape", 27);
    await shut();
    assert.equal(await focus(), "self");
    assert.notEqual(await t.eval("document.getElementById('self').ariaLabel"), await t.text("#settings-open"), "two buttons with one name");
    await t.eval("document.documentElement.style.fontSize = '200%'");
    await t.click("#self");
    await t.fits("the menu with large text");
    await t.eval("document.documentElement.style.fontSize = ''");
    await t.click("#people h1");
    await shut();
    // Back closes both: they belong to the page that was left.
    await t.eval("location.hash = 'max'"); await t.eval("location.hash = ''");
    await t.until("the list", "document.getElementById('people').checkVisibility()");
    await t.click("#self");
    await t.eval("history.back()");
    await t.until("the conversation", "document.getElementById('app').classList.contains('in-talk')");
    await t.eval("location.hash = ''");
    await t.until("the list again", "document.getElementById('people').checkVisibility()");
    assert.ok(!(await open()), "the menu survives Back");
    await t.menu("settings-open");
    await t.eval("history.back()");
    await t.until("the window to close with Back", "!document.getElementById('settings').open");
    await t.eval("location.hash = ''");
    await t.eval("document.getElementById('self').focus()");
    await press("Tab", 9);
    // Going on past its end closes it, too.
    await t.click("#self");
    for (let i = 0; i < 3; i++) await press("Tab", 9);
    await shut();
    // The window gives the focus back, and a press beside it closes it.
    await t.size([1100, 720]);
    await t.menu("settings-open");
    assert.deepEqual([await open(), await t.eval("document.getElementById('settings').open")], [false, true]);
    await press("Escape", 27);
    await t.until("the window to close", "!document.getElementById('settings').open");
    assert.equal(await focus(), "self");
    await t.menu("settings-open");
    const mouse = (type, x, y) => t.call("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
    // Not when a text is being selected and the mouse leaves the window.
    await t.part("password");
    const field = await t.eval("(() => { const r = document.getElementById('old-password').getBoundingClientRect(); return [r.x + 20, r.y + 20]; })()");
    await mouse("mousePressed", ...field); await mouse("mouseMoved", 5, 300); await mouse("mouseReleased", 5, 300);
    assert.ok(await t.eval("document.getElementById('settings').open"), "selecting a text closes the window");
    await mouse("mousePressed", 5, 300); await mouse("mouseReleased", 5, 300);
    await t.until("the window to close", "!document.getElementById('settings').open");
    await t.close();
  }],
  ["each part of the account window says itself what happened", async () => {
    const t = await Tab.open(await profile(), { width: 320, height: 568 });
    await t.signUp("nia");
    await t.menu("settings-open");
    const said = () => t.eval("[...document.querySelectorAll('#settings :is(.error, [role=status])')].filter((e) => e.textContent).map((e) => e.id)");
    for (const name of ["password", "key", "sessions", "delete"]) { await t.part(name); await t.fits(`the account window, ${name}`); await t.shot(`part-${name}`); }
    await t.part("key");
    assert.equal(await t.count("#settings [data-part][open]"), 1);
    await t.type("#key-password", "not my password");
    await t.click("#change-recovery");
    await t.error("key-error", "isn’t your current password");
    assert.equal(await t.eval("document.activeElement.id"), "change-recovery", "the focus is lost with the press");
    assert.deepEqual([await said(), await t.visible("#key-error")], [["key-error"], true]);
    await t.part("password");
    await t.type("#new-password", "half of a new");
    await t.click("#settings-close");
    await t.until("nothing to be left in it", "!document.getElementById('settings').open && ![...document.querySelectorAll('#settings input')].some((i) => i.value) && !document.querySelector('#settings [data-part][open]')");
    assert.deepEqual(await said(), []);
    await t.close();
  }],
  ["an answer that comes after the window was closed is told to the same person, and to nobody else", async () => {
    const t = await Tab.open(await profile());
    await t.signUp("ona");
    await t.eval("{ const honest = window.fetch; window.fetch = async (to, how) => { const r = await honest(to, how); if (to === '/password') await new Promise((go) => { window.answer = go; }); return r; }; }");
    const change = async (old, fresh) => {
      await t.eval("window.answer = null");
      await t.menu("settings-open");
      await t.part("password");
      await t.type("#old-password", old);
      await t.type("#new-password", fresh);
      await t.click("#change-password");
      await t.until("the answer to be on its way", "window.answer");
      await t.click("#settings-close");
    };
    const said = () => t.eval("[...document.querySelectorAll('#settings :is(.error, [role=status])')].map((e) => e.textContent).join('')");
    await change(PASSWORD, NEW_PASSWORD);
    await t.eval("answer()");
    await t.error("status", "Your password is changed.");
    assert.equal(await said(), "");
    await change(NEW_PASSWORD, PASSWORD);
    await t.menu("logout");
    await t.until("the door", "!document.getElementById('door').hidden");
    await t.signUp("pia");
    await t.eval("answer()");
    await sleep(200);
    assert.deepEqual([await said(), await t.text("#status")], ["", ""], "the next person is told");
    await t.close();
  }],
  ["a hint under a new password says what it still lacks, and a common one is refused", async () => {
    const t = await Tab.open(await profile(), { width: 390, height: 760 });
    assert.ok(!(await t.visible("#password-hint")), "a hint for a password that exists already");
    await t.click("#switch");
    await t.error("password-hint", "At least 8 characters, and any will do.");
    await t.shot("phone-sign-up");
    await t.type("#username", "Longname");
    for (const [more, words] of [["pass", "4 more characters."], ["wor", "1 more character."], ["d", "Too easy to guess."], ["s of a giraffe", "Long enough."]]) {
      await t.type("#password", more);
      await t.error("password-hint", words);
    }
    for (const bad of ["Password2026!", "longname1"]) {
      await t.eval("document.getElementById('password').value = ''");
      await t.type("#password", bad);
      await t.click("#enter");
      await t.error("account-error", "one of the first that others would try");
    }
    await t.shot("phone-common-password");
    assert.ok(!(await t.eval("document.getElementById('recovery').open")));
    await t.close();
  }],
  ["the account shows where it is logged in, and any other place can be logged out", async () => {
    const [here, there, third] = [await Tab.open(await profile(), { width: 390, height: 760 }), await Tab.open(await profile()), await Tab.open(await profile())];
    await here.signUp("lea");
    for (const t of [there, third]) { await t.account("lea", PASSWORD); await t.ready(); }
    await here.menu("settings-open");
    await here.until("the list", "document.querySelectorAll('#sessions li').length === 3");
    assert.equal(await here.text("#places"), "3 places");
    await here.shot("phone-settings");
    await here.part("sessions");
    const rows = await here.texts("#sessions li");
    assert.equal(rows.filter((r) => r.includes("This browser")).length, 1); assert.equal(await here.count("#sessions button"), 2);
    assert.ok(rows.every((r) => /^Chrome on Linux\n/.test(r) && r.includes("from 10.0.0.") && r.includes("logged in today")), rows.join("; "));
    assert.ok(await here.eval("document.documentElement.scrollWidth <= innerWidth && document.getElementById('settings').scrollWidth <= document.getElementById('settings').clientWidth"), "the page scrolls sideways");
    await here.shot("phone-places");
    await here.click("#sessions button");
    await here.shot("phone-sessions");
    await here.error("sessions-done", "It is logged out.");
    assert.equal(await here.eval("document.activeElement.closest('#sessions li')?.querySelector('strong').textContent"), "Chrome on Linux", "the focus is lost with the row");
    const isOut = (t) => t.eval("!document.getElementById('door').hidden");
    await until("one of them out", async () => (await isOut(there)) !== (await isOut(third)));
    await here.click("#end-others");
    await here.error("sessions-done", "logged out everywhere else");
    for (const t of [there, third]) await t.until("the door", "!document.getElementById('door').hidden");
    assert.equal(await here.count("#sessions li"), 1); assert.ok(!(await here.visible("#end-others")));
    for (const t of [here, there, third]) await t.close();
  }],
  ["a deleted account is gone, and its messages stay with the others under no name", async () => {
    const [sue, tom] = [await Tab.open(await profile()), await Tab.open(await profile())];
    await sue.signUp("sue"); await tom.signUp("tom");
    await sue.eval("location.hash = 'tom'");
    await sue.until("the conversation", "document.getElementById('peer').textContent === 'tom'");
    await sue.say("I will be gone soon");
    await tom.until("the message", "document.querySelector('#talks .last')?.textContent === 'I will be gone soon'");
    await sue.menu("settings-open");
    await sue.part("delete");
    await sue.click("#delete-start");
    await sue.type("#delete-password", "not my password");
    await sue.click("#delete-now");
    await sue.error("delete-error", "isn’t your current password");
    await sue.shot("delete");
    await sue.click("#delete-cancel");
    assert.ok(!(await sue.visible("#delete")) && await sue.visible("#delete-start"));
    await sue.click("#delete-start");
    await sue.type("#delete-password", PASSWORD);
    await sue.click("#delete-now");
    await sue.error("account-done", "Your account is deleted.");
    assert.equal(await sue.accountKey("sue"), null);
    assert.ok(!(await sue.eval("JSON.stringify({ ...localStorage, ...sessionStorage })")).includes("tom"));
    await sue.account("sue", PASSWORD);
    await sue.error("account-error", "match");
    await tom.eval("location.reload()");
    await tom.until("the message", "document.querySelector('#talks strong')?.textContent === 'Deleted account'");
    await tom.click("#talks a");
    await tom.until("the conversation", "document.getElementById('peer').textContent === 'Deleted account'");
    assert.deepEqual([await tom.visible("#composer"), await tom.visible("#gone"), await tom.text("#peer-status")], [false, true, ""]);
    assert.ok((await tom.text("#messages")).includes("I will be gone soon"));
    await tom.shot("deleted-account");
    await tom.until("it is read", "!document.querySelector('.count')");
    await sue.close(); await tom.close();
  }],
  ),
  ["changing the password needs the old one, and logs out everywhere else", async () => {
    const [here, there] = [await Tab.open(await profile()), await Tab.open(await profile())];
    await here.signUp("ida");
    accountKeys.push(await here.accountKey("ida"));
    await there.account("ida", PASSWORD);
    await there.ready();
    assert.equal(await there.accountKey("ida"), accountKeys.at(-1), "another browser opened another key");
    await here.menu("settings-open");
    await here.part("password");
    await here.type("#old-password", "not my password");
    await here.type("#new-password", NEW_PASSWORD);
    await here.click("#change-password");
    await here.error("password-error", "isn’t your current password");
    await here.eval("document.getElementById('old-password').value = ''");
    await here.type("#old-password", PASSWORD);
    await here.click("#change-password");
    await here.error("password-done", "Your password is changed");
    await here.shot("settings");
    assert.equal(await here.eval("document.getElementById('old-password').value + document.getElementById('new-password').value"), "");
    await there.until("the door", "!document.getElementById('door').hidden");
    await here.click("#settings-close");
    await here.ready();
    await there.account("ida", NEW_PASSWORD);
    await there.ready();
    assert.equal(await there.accountKey("ida"), accountKeys.at(-1), "the account key changed with the password");
    await here.close(); await there.close();
  }],
  ["a new recovery key replaces the old one, and brings back an account whose password is forgotten", async () => {
    const t = await Tab.open(await profile(), { width: 390, height: 760 });
    const old = await t.signUp("joy");
    accountKeys.push(await t.accountKey("joy"));
    await t.menu("settings-open");
    await t.part("key");
    await t.type("#key-password", PASSWORD);
    await t.click("#change-recovery");
    const now = await t.saveKey();
    assert.notEqual(now, old);
    await t.error("key-done", "new recovery key works");
    await t.click("#settings-close");
    // Someone else, or the same person on a new computer.
    const other = await Tab.open(await profile(), { width: 390, height: 760 });
    await other.click("#forgot");
    await other.type("#username", "Joy");
    await other.type("#recovery-key", old);
    await other.type("#password", NEW_PASSWORD);
    await other.click("#enter");
    await other.error("account-error", "recovery key don’t match");
    await other.eval("document.getElementById('recovery-key').value = ''");
    await other.type("#recovery-key", now.slice(5));
    await other.click("#enter");
    await other.error("account-error", "8 groups of 4");
    await other.shot("phone-forgot");
    await other.eval("document.getElementById('recovery-key').value = ''");
    await other.type("#recovery-key", now.toLowerCase().replaceAll("-", " ").replaceAll("0", "o").replaceAll("1", "l"));
    await other.click("#enter");
    await other.until("the recovery key", "document.getElementById('recovery').open");
    assert.ok(await other.eval("document.documentElement.scrollWidth <= innerWidth && document.getElementById('recovery').scrollWidth <= document.getElementById('recovery').clientWidth"), "the page scrolls sideways");
    await other.shot("phone-recovery-key");
    assert.notEqual(await other.saveKey(), now);
    await other.ready();
    assert.equal(await other.accountKey("joy"), accountKeys.at(-1), "the old messages would be lost");
    await t.until("the door", "!document.getElementById('door').hidden");
    await t.account("joy", PASSWORD);
    await t.error("account-error", "match");
    await t.close(); await other.close();
  }],
  ["a lying server gets no secret, and no key of its choice is taken for ours", async () => {
    const t = await Tab.open(await profile());
    await t.signUp("kim");
    accountKeys.push(await t.accountKey("kim"));
    const out = async () => { await t.menu("logout"); await t.until("the door", "!document.getElementById('door').hidden"); };
    const refused = async () => {
      await t.eval("document.getElementById('account').reset()");
      await t.account("kim", PASSWORD);
      await t.error("account-error", "doesn’t fit your account");
      assert.equal(await t.eval("honest('/me').then((r) => r.status)"), 401, "still logged in");
    };
    await out();
    assert.equal(await t.accountKey("kim"), null, "the account key stayed after logging out");
    await t.lie("/login/start", "(a) => ({ ...a, memory_kib: 8 })");
    await refused();
    assert.deepEqual(await t.eval("asked"), ["/login/start"], "a secret made with weak settings was sent");
    await t.lie("/login", "(a) => ({ ...a, sealed_key: a.sealed_key.replace(/^../, (b) => (b === '00' ? '01' : '00')) })");
    await refused();
    await t.eval(`import("/keys.js").then((k) => k.keep("kim", new Uint8Array(32), 2))`);
    await t.lie("/none", "(a) => a");
    await refused();
    await t.eval(`import("/keys.js").then((k) => k.forget())`);
    await t.eval("document.getElementById('account').reset()");
    await t.account("kim", PASSWORD);
    await t.ready();
    assert.equal(await t.accountKey("kim"), accountKeys.at(-1));
    await t.close();
  }],
  ["no password and no key is in the database or its log", () => nothingSecret("ida", ["ida", "I will be gone soon"], 3, 9)],
  ["the server's log tells of failures and changes, and holds nothing secret", () => logTells("account created, ida, 10.0.0.", "wrong password, ida, 10.0.0.", "password changed, ", "account recovered, ")],
  ["nothing went wrong unseen with the accounts", nothingUnseen],
];
const chatChecks = [
  ["a wrong login says so, and creating an account logs in", async () => {
    adaProfile = await profile();
    ada = await Tab.open(adaProfile);
    await sleep(shots ? 1800 : 0);
    await ada.shot("door");
    await ada.account("ada", PASSWORD);
    await ada.until("the reason", "document.getElementById('account-error').textContent.includes('match')");
    await ada.eval("document.getElementById('account').reset()");
    await ada.signUp("Ada");
    accountKeys.push(await ada.accountKey("ada"));
    assert.match(accountKeys[0], /^[0-9a-f]{64}$/);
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
    await ben.saveKey();
    await ben.ready();
  }],
  ["the address of the form is no conversation, and someone may be called login", async () => {
    const t = await Tab.open(await profile());
    await t.signUp("login");
    assert.deepEqual([await t.eval("location.hash"), await t.text("#peer"), await t.visible("#composer")], ["", "", false]);
    const other = await Tab.open(adaProfile, { address: "/#login" });
    await other.ready();
    await other.until("the conversation", "document.getElementById('peer').textContent === 'login' && document.getElementById('composer').checkVisibility()");
    await t.close(); await other.close();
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
    assert.ok(await ada.eval("document.getElementById('send').disabled"));
    await ada.eval("document.getElementById('body').value = ''; document.getElementById('body').oninput()");
  }],
  ["the button sends", async () => {
    const off = () => ada.eval("document.getElementById('send').disabled"), before = await ada.count("#messages .out");
    assert.deepEqual([await off(), await ada.text("#send .sr")], [true, "Send"]);
    await ada.type("#body", "  ");
    assert.ok(await off(), "sends nothing but spaces");
    await ada.type("#body", "By the button");
    assert.ok(!(await off()));
    await ada.shot("ready-to-send");
    await ada.click("#send");
    await ben.until("the message", "[...document.querySelectorAll('#messages .body')].at(-1).textContent === 'By the button'");
    await ada.until("it here as well", `document.querySelectorAll("#messages .out").length === ${before + 1}`);
    assert.deepEqual([await off(), await ada.eval("document.activeElement.id")], [true, "body"]);
  }],
  ["no conversation opens with someone who doesn't exist", async () => {
    await ada.type("#find-name", "nobody_here");
    await ada.enter();
    await ada.error("find-error", "Nobody here is called nobody_here.");
    assert.deepEqual([await ada.text("#peer"), await ada.eval("location.hash")], ["ben", "#ben"], "the conversation that was open is gone");
    assert.equal(await ada.eval("document.getElementById('find-name').value"), "nobody_here", "a typing mistake can't be corrected");
    await ada.shot("nobody");
    await ada.type("#find-name", "2");
    assert.equal(await ada.text("#find-error"), "", "the answer about another name stayed");
    await ada.eval("document.getElementById('find-name').value = ''");
    // The same for a name in the address.
    await ada.eval("location.hash = 'nobody_here'");
    await ada.error("find-error", "Nobody here is called nobody_here.");
    assert.deepEqual([await ada.text("#peer"), await ada.eval("location.hash"), await ada.visible("#composer")], ["", "", false]);
    await ada.eval("location.hash = 'ben'");
    await ada.until("the way back", "document.getElementById('peer').textContent === 'ben'");
    assert.equal(await ada.text("#find-error"), "");
  }],
  ["a message written while the server is down arrives once, after it returns", async () => {
    await stopServer("SIGKILL");
    await ada.until("the notice", "document.getElementById('status').textContent.startsWith('Not connected')");
    assert.equal(await ada.text("#peer-status"), "", "still claims to know who is online");
    await ada.type("#find-name", "cara");
    await ada.enter();
    await ada.error("find-error", "Can’t reach the server");
    assert.equal(await ada.text("#peer"), "ben");
    await ada.eval("document.getElementById('find-name').value = ''; document.getElementById('body').focus()");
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
    assert.equal(before.length, 6);
    await ada.call("Page.reload");
    await ada.until("a new page", "performance.now() < 4000 && !document.getElementById('app').hidden");
    await ada.ready();
    assert.deepEqual(await ada.texts("#messages .body"), before);
    await sleep(shots ? 500 : 0);
    await ada.shot("chat");
  }],
  ["a long history arrives whole and in order, and unread messages survive a reload", async () => {
    const cara = await noBrowser("cara");
    // Ada writes first, or Cara would be a stranger and could send her only a few.
    await greet(ada, "cara");
    await cara.send("ada", Array.from({ length: 450 }, (_, i) => `Note ${i + 1}`));
    const elsewhere = await Tab.open(adaProfile);
    await elsewhere.until("the count there", "document.querySelector('.count')?.textContent === '99+'");
    cara.leave();
    await ada.until("the count", "document.querySelector('.count')?.textContent === '99+'");
    await ada.call("Page.reload");
    await ada.until("a new page", "performance.now() < 4000 && !document.getElementById('app').hidden");
    await ada.ready();
    await ada.until("the count again", "document.querySelector('.count')?.textContent === '99+'");
    await ada.click("#talks a[href='#cara']");
    await ada.until("the newest", "[...document.querySelectorAll('#messages .body')].at(-1)?.textContent === 'Note 450'");
    await elsewhere.until("the count to go there too", "!document.querySelector('.count')");
    await call("Target.closeTarget", { targetId: elsewhere.targetId });
    assert.equal(await ada.count("#messages li"), 50);
    assert.ok(await ada.eval("(() => { const s = document.getElementById('scroll'); return s.scrollHeight - s.scrollTop - s.clientHeight < 5; })()"), "not scrolled to the end");
    // The button is for whoever can't scroll.
    for (let n = 50; n < 451; n += 50) {
      await ada.eval("document.getElementById('earlier').click()");
      await ada.until("the ones before", `document.querySelectorAll('#messages li').length === ${Math.min(n + 50, 451)}`);
    }
    assert.deepEqual(await ada.texts("#messages .body"), ["Hello cara", ...Array.from({ length: 450 }, (_, i) => `Note ${i + 1}`)]);
    assert.ok(!(await ada.visible("#earlier")));
  }],
  ["the field finds conversations while one types", async () => {
    const names = () => ada.eval("[...document.querySelectorAll('#talks a')].map((a) => a.hash.slice(1))"), row = "#write-to", find = async (text) => { await ada.eval("document.getElementById('find-name').value = ''"); await ada.type("#find-name", text); };
    assert.deepEqual((await names()).sort(), ["ben", "cara"]);
    assert.ok(!(await ada.visible(row)));
    await find("Bé");
    assert.deepEqual([await names(), await ada.visible(row)], [["ben"], false]);
    await ada.shot("find");
    // What arrives meanwhile is drawn into the same few, and takes nothing away from whoever is typing.
    await ben.say("Are you looking for me?");
    await ada.until("the message", "document.querySelector('#talks .last').textContent === 'Are you looking for me?'");
    assert.deepEqual([await names(), await ada.eval("document.getElementById('find-name').value"), await ada.eval("document.activeElement.id")], [["ben"], "Bé", "find-name"]);
    // Down goes to the first row, and Up comes back.
    const press = async (key) => { for (const type of ["keyDown", "keyUp"]) await ada.call("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: { ArrowUp: 38, ArrowDown: 40 }[key] }); };
    await press("ArrowDown");
    assert.equal(await ada.eval("document.activeElement.hash"), "#ben");
    await press("ArrowUp");
    assert.equal(await ada.eval("document.activeElement.id"), "find-name");
    // Someone new: the server is asked only when the row is pressed.
    await find("Zóe");
    assert.deepEqual([await names(), await ada.text(row)], [[], "Write to zoe"]);
    await ada.shot("find-new");
    await ada.click(row);
    await ada.error("find-error", "Nobody here is called zoe.");
    assert.deepEqual([await ada.visible(row), await ada.eval("document.activeElement.id")], [false, "find-name"], "still offers to write to nobody");
    await ada.eval("document.getElementById('find-name').value = ''");
    await ada.type("#find-name", "zo");
    assert.deepEqual([await names(), await ada.visible(row), await ada.visible("#nobody-like")], [[], false, true]);
    await find("ben");
    assert.ok(!(await ada.visible(row)), "offers someone who is in the list already");
    await ada.eval("document.getElementById('find-name').select()");
    await press("Backspace");
    await ada.eval("document.getElementById('find-name').value = ''; document.getElementById('find-name').dispatchEvent(new Event('input'))");
    assert.equal((await names()).length, 2);
    // Opening a conversation ends the search.
    await find("car");
    await ada.click("#talks a");
    await ada.until("the conversation", "document.getElementById('peer').textContent === 'cara'");
    await ada.until("the whole list", "document.getElementById('find-name').value === '' && document.querySelectorAll('#talks a').length === 2");
  }],
  ["Enter means the name as it is written", async () => {
    await ada.type("#find-name", "be");
    await ada.enter();
    await ada.error("find-error", "3 to 32 letters");
    await ada.type("#find-name", "nn");
    await ada.enter();
    await ada.error("find-error", "Nobody here is called benn.");
    assert.equal(await ada.eval("location.hash"), "#cara", "opened someone else");
    await ada.eval("document.getElementById('find').reset()");
    await ada.type("#find-name", "Ben");
    await ada.enter();
    await ada.until("the conversation", "document.getElementById('peer').textContent === 'ben'");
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
  }],
  ["logging out ends every tab, and leaves no messages or names behind", async () => {
    const other = await Tab.open(adaProfile, { address: "/#ben" });
    await other.ready();
    // The end of the connection arrives before the answer to the request, which can happen by itself too.
    await ada.eval("{ const honest = window.fetch; window.fetch = async (...a) => { const r = await honest(...a); if (a[0] === '/logout') await new Promise((ok) => setTimeout(ok, 300)); return r; }; }");
    await ada.menu("logout");
    for (const t of [ada, other]) {
      await t.until("the door", "!document.getElementById('door').hidden");
      assert.equal(await t.count("#messages li, #talks li"), 0);
      assert.equal(await t.eval("sessionStorage.length"), 0);
      assert.ok(!(await t.eval("JSON.stringify(localStorage)")).includes("ben"));
      assert.equal(await t.eval("location.hash"), "#log-in");
      await until("the account key to go", async () => (await t.accountKey("ada")) === null);
    }
    assert.equal((await ada.eval("fetch('/me').then((r) => r.status)")), 401);
    await ada.account("ada", PASSWORD);
    await ada.ready();
    await ada.until("the conversations", "document.querySelectorAll('#talks li').length === 2");
    assert.equal(await ada.count(".count"), 0);
  }],
  ["a tab never carries on as someone else who logged in, and keeps what it couldn't send", async () => {
    const shared = await profile(), watcher = await Tab.open(await profile());
    await watcher.signUp("eve");
    const first = await Tab.open(shared), second = await Tab.open(shared);
    await first.signUp("fay");
    await first.eval("location.hash = 'eve'");
    await first.until("the conversation", "document.getElementById('peer').textContent === 'eve'");
    // The first tab loses the server, and Gus logs in in the second before it is back.
    await stopServer("SIGKILL");
    await first.until("the notice", "document.getElementById('status').textContent.startsWith('Not connected')");
    await first.call("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await first.say("Fay wrote this.");
    await startServer();
    await second.signUp("gus");
    await first.call("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await first.until("the door", "!document.getElementById('door').hidden", 40000);
    assert.equal(await first.text("#account-error"), "You were logged out before a message was sent. Log in as fay in this tab to send it.");
    assert.ok(await first.visible("#account") && !(await first.visible("#try")), "the front page is in the way");
    await watcher.until("a connection again", "document.getElementById('status').textContent === ''", 40000);
    assert.equal(await watcher.count("#talks li"), 0, "the message went out under another name");
    // Logging in over Gus's session ends it, in his tab too.
    await first.account("fay", PASSWORD);
    await first.ready();
    await watcher.until("the message", "document.querySelector('#talks strong')?.textContent === 'fay' && document.querySelector('#talks .last').textContent === 'Fay wrote this.'");
    await second.until("the door", "!document.getElementById('door').hidden");
    for (const t of [first, second, watcher]) await t.close();
    await ada.ready();
  }],
  ...together(
  ["three people talk in a group", async () => {
    const [a, b] = await couple("gala", "hugo"), c = await Tab.open(await profile(), { before: WATCHED });
    await c.signUp("ines");
    await a.click("#group-new");
    await a.until("the window", "document.getElementById('making').open && document.activeElement.id === 'making-name'");
    await a.call("Input.insertText", { text: "Trip to Róma" });
    await a.click("#making-people label");
    await a.type("#making-who", "Ines");
    await a.click("#making-add");
    await a.until("both to be chosen", "[...document.querySelectorAll('#making-people input:checked')].map((e) => e.value).sort().join() === 'hugo,ines'");
    await a.type("#making-who", "nobody_at_all");
    await a.click("#making-add");
    await a.error("making-error", "Nobody here is called nobody_at_all.");
    // A name that nobody has holds the group up. One that is right is taken along without the button beside it.
    await a.click("#making-go");
    await sleep(200); assert.ok(await a.visible("#making-form"));
    await a.click('#making-people input[value="ines"]');
    await a.eval("document.getElementById('making-who').select()"); await a.call("Input.insertText", { text: "ines" });
    await a.click("#making-go");
    await a.until("what came of it", "document.querySelectorAll('#making-done li').length === 2 && ![...document.querySelectorAll('#making-done li')].some((e) => e.innerText.includes('…'))");
    assert.deepEqual((await a.texts("#making-done li div")).map((t) => t.replace(/\s+/g, " ")).sort(), ["hugo Added", "ines Invited"]);
    await a.click("#making-open");
    await a.until("the group", "location.hash.startsWith('#group-') && !document.getElementById('making').open && document.getElementById('peer-status').innerText === '2 people'");
    const group = await a.eval("location.hash");
    assert.deepEqual(await a.changes(), ["You made the group “\u2068Trip to Róma\u2069”", "You added hugo"]);
    // Whoever is only asked hears of it in the list.
    await c.row("gala invites you");
    await b.eval(`location.hash = "${group}"`); await c.eval(`location.hash = "${group}"`);
    await c.until("the question", "document.getElementById('invitation').checkVisibility()");
    assert.match(await c.text("#invitation p"), /^gala invites you to .?Trip to Róma.?\. 2 people are in it\.$/);
    assert.ok(!(await c.visible("#composer")));
    await c.click("#join");
    await a.tells("ines joined"); await c.tells("You joined");
    await c.until("the field", "document.activeElement.id === 'body' && document.getElementById('peer-status').innerText === '3 people'");
    await a.say("Hello both");
    await a.say("Who drives?");
    for (const t of [b, c]) await t.says(5, "Who drives?");
    await b.say("Me"); await c.say("Not me");
    for (const t of [a, b, c]) await t.says(7, "Not me");
    // A name above each run of someone else, and none above my own.
    assert.deepEqual((await a.texts("#messages .by")).filter(Boolean), ["hugo", "ines"]);
    assert.deepEqual((await c.texts("#messages .by")).filter(Boolean), ["gala", "hugo"]);
    await b.eval("location.hash = ''"); await b.row("ines: Not me");
    await b.eval(`location.hash = "${group}"`); await b.ready();
    await b.type("#body", "I"); await a.until("who is writing", "document.getElementById('peer-status').innerText === 'hugo is writing'");
    await c.type("#body", "I"); await a.until("both", "/^(hugo and ines|ines and hugo) are writing$/.test(document.getElementById('peer-status').innerText)");
    // The window of the group. Only its admin can change it.
    await b.click("#peer button");
    await b.until("the window", "document.getElementById('group').open");
    assert.deepEqual((await b.texts("#group-people li div")).map((t) => t.replace(/\s+/g, " ")), ["gala Admin", "hugo You", "ines"]);
    assert.ok(!(await b.visible("#group-add")) && !(await b.visible("#group-rename")) && await b.visible("#group-leave"));
    await a.click("#peer button");
    await a.click('#group-people [data-user="ines"] .remove'); await a.click("#sure-yes");
    await c.tells("gala removed you"); await b.tells("gala removed ines");
    await a.click('#group-people [data-user="hugo"] .promote'); await a.click("#sure-yes");
    await b.tells("gala made you an admin");
    await b.until("the buttons of an admin", "document.getElementById('group-add').checkVisibility()");
    await a.click("#group-rename summary");
    // The field gets the name of today and the focus a moment after it opens.
    await a.until("the field", "document.activeElement.id === 'group-name' && document.activeElement.value === 'Trip to Róma'");
    await a.eval("document.getElementById('group-name').select()"); await a.call("Input.insertText", { text: "Róma" }); await a.enter();
    await b.tells("gala changed the name to “\u2068Róma\u2069”");
    await b.until("the new name", "document.getElementById('peer').innerText === 'Róma' && document.getElementById('group-title').innerText === 'Róma'");
    // Whoever is out has the old one, and can still read.
    assert.equal(await c.text("#peer"), "Trip to Róma");
    assert.ok(!(await c.visible("#composer")) && (await c.text("#gone")).includes("no longer in this group") && await c.count("#messages li") > 4);
    await a.eval("document.getElementById('group').close()");
    // An admin can take a message of someone else from everyone.
    await a.act(6, "delete"); await a.click("#remove-now");
    await b.says(6, "Deleted by an admin");
    for (const t of [a, b, c]) await t.close();
  }],
  ["an invitation can be accepted or declined", async () => {
    const { id, all: [a, b] } = await company(["juno", "karl"]), c = await Tab.open(await profile(), { before: WATCHED, width: 390, height: 760 });
    await c.signUp("lena");
    await a.click("#peer button"); await a.type("#group-who", "lena"); await a.enter();
    await a.error("group-done", "lena was invited.");
    await a.until("who is asked", "document.querySelector('#group-asked li')?.innerText.includes('lena')");
    assert.ok(!(await b.count("#group-asked li")));
    await c.row("juno invites you");
    assert.equal(await c.eval("document.title"), "(1) Blood chat");
    await c.click("#talks a"); await c.fits("an invitation");
    await c.click("#decline");
    await c.until("the list", "location.hash === '' && document.querySelectorAll('#talks a').length === 0 && document.title === 'Blood chat'");
    await a.until("nobody asked", "!document.querySelector('#group-asked li')");
    await a.type("#group-who", "lena"); await a.enter();
    await a.error("group-error", "lena can’t be asked again.");
    // Taken back while they look at it.
    const d = await Tab.open(await profile(), { before: WATCHED });
    await d.signUp("milo");
    await a.eval("document.getElementById('group-who').select()"); await a.call("Input.insertText", { text: "milo" }); await a.enter();
    await d.row("juno invites you"); await d.click("#talks a");
    await d.until("the question", "document.getElementById('invitation').checkVisibility()");
    await a.click("#group-asked button");
    await d.until("the list", "location.hash === '' && document.querySelectorAll('#talks a').length === 0");
    // The answer can cross with that on its way. Then it says why nothing comes of it.
    const e = await Tab.open(await profile(), { before: WATCHED });
    await e.signUp("nils");
    await a.eval("document.getElementById('group-who').select()"); await a.call("Input.insertText", { text: "nils" }); await a.enter();
    await e.row("juno invites you"); await e.click("#talks a");
    await e.until("the question", "document.getElementById('invitation').checkVisibility()");
    await e.eval("{ const s = sockets.at(-1), honest = s.onmessage; s.onmessage = (m) => { if (JSON.parse(m.data).role !== 'none') honest(m); }; }");
    await a.click("#group-asked button"); await a.until("nobody asked", "!document.querySelector('#group-asked li')");
    await e.click("#join");
    await e.until("the reason", "location.hash === '' && document.querySelectorAll('#talks a').length === 0 && document.getElementById('status').textContent.includes('no longer asked to join')");
    await e.close();
    // Nobody finds a group by its address.
    await d.eval(`location.hash = "group-${id}"`);
    await d.until("the list again", "location.hash === '' && document.getElementById('status').textContent.includes('You aren’t in that group')");
    for (const t of [a, b, c, d]) await t.close();
  }],
  ["removed while offline: what I wrote says why it wasn't sent", async () => {
    const { id, all: [a, b] } = await company(["nadia", "otto"]);
    await b.cut(true);
    await b.say("Am I still in?");
    await a.tell({ type: "remove", conversation: id, user: "otto" });
    await a.tells("You removed otto");
    await a.say("Now he is gone");
    await b.cut(false); await b.eval("dispatchEvent(new Event('online'))");
    await b.until("why not", "document.querySelector('#messages .failed .note')?.innerText === 'Not sent. You are no longer in this group.'");
    await b.tells("nadia removed you");
    const sent = await b.eval("said.filter((m) => m.type === 'send' && m.body === 'Am I still in?').length");
    await sleep(2500);
    assert.equal(await b.eval("said.filter((m) => m.type === 'send' && m.body === 'Am I still in?').length"), sent, "it is tried without end");
    assert.ok(!(await b.text("#messages")).includes("Now he is gone") && !(await b.visible("#composer")));
    // Back again, both times are there and what was between isn't.
    await a.tell({ type: "add", conversation: id, user: "otto" });
    await b.tells("nadia added you");
    await b.until("the field", "document.getElementById('composer').checkVisibility()");
    await a.say("Welcome back"); await b.says(6 , "Welcome back");
    assert.deepEqual(await b.changes(), ["nadia added you", "nadia removed you", "nadia added you"]);
    await b.call("Page.reload"); await b.ready(); await b.says(6, "Welcome back");
    assert.deepEqual(await b.changes(), ["nadia added you", "nadia removed you", "nadia added you"]);
    for (const t of [a, b]) await t.close();
  }],
  ["a group called pina isn't pina", async () => {
    const [a, b] = await couple("odin", "pina", { width: 320, height: 568 });
    const wide = "W".repeat(64), html = "<img src=x onerror=alert(1)>", names = ["pina", "Same", "Same", html, "\u202egnol si eman siht \u05d0", "שלום לכולם", wide];
    for (const name of names) await a.tell({ type: "create", name });
    await a.eval("location.hash = ''");
    await a.until("all of them", `document.querySelectorAll('#talks a').length === ${names.length + 1}`);
    assert.deepEqual((await a.texts('#talks a[href^="#group-"] bdi')).sort(), [...names].sort());
    // A person has a letter, and a group two people. Whoever hears the page is told as well.
    assert.equal(await a.eval(`document.querySelector('#talks a[href="#pina"] .face').textContent`), "p");
    assert.equal(await a.count('#talks a[href^="#group-"] .face use[href="#i-people"]'), names.length);
    assert.equal(await a.eval(`document.querySelector('#talks a[href="#pina"] .name').textContent`), "pina (online)");
    assert.ok((await a.eval(`[...document.querySelectorAll('#talks a[href^="#group-"] .name')].map((e) => e.textContent)`)).includes("pina (group)"));
    for (const size of [...SIZES, [1280, 800]]) { await a.size(size); await a.fits(`names in the list at ${size}`); }
    await a.size([320, 568]);
    for (const name of names) {
      await a.eval(`[...document.querySelectorAll('#talks a[href^="#group-"]')].find((e) => e.querySelector('bdi').textContent === ${JSON.stringify(name)}).click()`);
      await a.until(name, `document.getElementById('peer').textContent === ${JSON.stringify(name)}`);
      await a.fits(`the group ${name}`);
      await a.click("#peer button"); await a.fits(`the window of ${name}`);
      await a.eval("document.getElementById('group').close(); location.hash = ''");
    }
    assert.equal(await a.count("#talk img, #people img, dialog img"), 0);
    // A name can't end the marks around it, and turn the words after it around.
    await a.tell({ type: "create", name: "in\u2069\u202eside" });
    await a.until("the row", `[...document.querySelectorAll('#talks .last')].some((e) => e.textContent === "You made the group “\u2068inside\u2069”")`);
    await a.shot("group-names");
    // Searching for the name finds both, and Enter still goes to the person.
    await a.type("#find-name", "pina"); assert.equal(await a.count("#talks a"), 2);
    await a.enter(); await a.until("the person", "location.hash === '#pina'");
    // A name that is too long is counted in bytes.
    await a.eval("location.hash = ''"); await a.click("#group-new"); await a.until("the window", "document.getElementById('making').open");
    await a.call("Input.insertText", { text: "é".repeat(65) }); await a.click("#making-go"); await a.error("making-error", "That name is too long.");
    await a.close(); await b.close();
  }],
  ["two ticks once everyone has read it", async () => {
    const { id, all: [a, b, c] } = await company(["rosa", "sven", "tara"]);
    await b.eval("location.hash = ''"); await c.eval("location.hash = ''");
    await a.say("Read me");
    const state = `document.querySelector('#messages li[data-n="4"] .note')?.innerText`;
    await a.until("one tick", `${state}?.includes("Sent")`);
    const seen = (t) => t.until("it to be read", `document.querySelector('#messages li[data-n="4"]') !== null && said.some((m) => m.type === 'read' && m.up_to === 4)`);
    await b.eval(`location.hash = "group-${id}"`); await seen(b); await sleep(300);
    assert.ok((await a.eval(state)).includes("Sent"), "one of two has read it");
    await c.eval(`location.hash = "group-${id}"`); await seen(c);
    await a.until("two ticks", `${state}.includes("Read")`);
    // Someone who comes later never had it, so it stays read.
    const d = await Tab.open(await profile(), { before: WATCHED }); await d.signUp("umar");
    await a.tell({ type: "send", to: "umar", body: "Hi" }); await d.row("rosa"); await d.tell({ type: "send", to: "rosa", body: "Hi" }); await a.row("umar");
    await a.tell({ type: "add", conversation: id, user: "umar" }); await a.tells("You added umar"); await sleep(200);
    assert.ok((await a.eval(state)).includes("Read"));
    for (const t of [a, b, c, d]) await t.close();
  }],
  ["leaving asks first, and what was said stays readable", async () => {
    const { all: [a, b] } = await company(["valda", "wilhelmina"], { width: 390, height: 760 });
    await a.say("Bye then"); await b.says(3, "Bye then");
    await a.click("#peer button");
    // On the smallest phone the buttons beside a name leave it alone.
    await a.size([320, 568]); await a.fits("the window of a group");
    assert.ok(await a.eval(`(() => { const li = document.querySelector('#group-people [data-user="wilhelmina"]'), text = document.createRange(); text.selectNodeContents(li.querySelector("b")); const n = text.getBoundingClientRect(), c = li.querySelector(".can").getBoundingClientRect(); return n.right <= c.left || n.bottom <= c.top; })()`), "the buttons cover the name");
    await a.size([390, 760]);
    await a.click("#group-leave");
    await a.until("the question", "document.getElementById('sure').open");
    await a.fits("the question"); await a.click("#sure-no");
    assert.ok(await a.visible("#group-people")); await a.click("#group-leave"); await a.click("#sure-yes");
    await a.until("the end", "!document.getElementById('group').open && document.getElementById('gone').checkVisibility() && !document.getElementById('composer').checkVisibility()");
    await a.tells("You left. wilhelmina is an admin now"); await b.tells("valda left. You are an admin now");
    await b.say("Alone at last"); await sleep(200);
    await a.call("Page.reload"); await a.ready(); await a.says(3, "Bye then");
    assert.ok(!(await a.text("#messages")).includes("Alone at last") && !(await a.visible("#composer")));
    // Nothing can be answered or changed any more, but still be put away.
    assert.equal(await a.eval(`document.querySelector('#messages li[data-n="3"] .reply').hidden`), true);
    await a.act(3, "hide"); await a.until("it to go", `!document.querySelector('#messages li[data-n="3"]')`);
    assert.equal(await a.count("#peer button"), 0);
    for (const t of [a, b]) await t.close();
  }],
  ["an unknown kind says that the page needs an update and breaks nothing", async () => {
    const [a, b] = await couple("xaver", "yorick");
    await a.eval(`{ const s = sockets.at(-1), says = (m) => s.onmessage({ data: JSON.stringify(m) });
      says({ type: "conversation", id: 77, kind: "channel", name: "News", role: "reader", first: 1, last: 4, read: 0, hides: 0, members: [], unread: 4 });
      says({ type: "event", conversation: 77, event: { n: 5, kind: "poll", by: "yorick", at: 1, body: "?" } });
      says({ type: "something_new" }); }`);
    await a.until("the advice", "document.getElementById('status').textContent === 'There is a new version of this page. Reload it.'");
    // An event that this page doesn't know is counted, and not shown.
    await a.eval(`import("/chat.js").then(() => { const s = sockets.at(-1), id = said.find((m) => m.conversation)?.conversation; s.onmessage({ data: JSON.stringify({ type: "event", conversation: id, event: { n: 3, kind: "poll", by: "yorick", at: Date.now(), body: "?" } }) }); })`);
    await sleep(100);
    assert.equal(await a.count("#talks a"), 1); assert.equal(await a.count("#messages li"), 2);
    await a.close(); await b.close();
  }],
  ["a deleted account has left", async () => {
    const { all: [a, b, c] } = await company(["zara", "abdul", "boris"]);
    await a.say("I made this"); await b.says(4, "I made this");
    await a.menu("settings-open"); await a.part("delete"); await a.click("#delete-start"); await a.type("#delete-password", PASSWORD); await a.click("#delete-now");
    await b.tells("Deleted account left. You are an admin now"); await c.tells("Deleted account left. abdul is an admin now");
    await b.until("two people", "document.getElementById('peer-status').innerText === '2 people'");
    assert.ok(await b.visible("#composer"));
    await b.call("Page.reload"); await b.ready(); await b.says(4, "I made this");
    assert.ok(!(await b.text("#messages")).includes("zara") && (await b.text("#messages .by")) === "Deleted account");
    await b.close(); await c.close(); await call("Target.closeTarget", { targetId: a.targetId }); tabs.delete(a.session);
  }],
  ["a group of three is made by keyboard alone", async () => {
    const [a, b] = await couple("cleo", "dirk"), c = await Tab.open(await profile(), { before: WATCHED });
    await c.signUp("ella");
    const at = () => a.eval("document.activeElement.id"), to = async (id) => { for (let i = 0; i < 12 && await at() !== id; i++) await a.key("Tab"); assert.equal(await at(), id); };
    await a.eval("document.getElementById('group-new').focus()"); await a.enter();
    await a.until("the name", "document.activeElement.id === 'making-name'");
    await a.call("Input.insertText", { text: "Keys" }); await a.key("Tab");
    assert.equal(await a.eval("document.activeElement.value"), "dirk");
    assert.notEqual(await a.eval("getComputedStyle(document.activeElement).outlineStyle"), "none", "nobody sees which box has the focus");
    for (const type of ["keyDown", "keyUp"]) await a.call("Input.dispatchKeyEvent", { type, key: " ", code: "Space", windowsVirtualKeyCode: 32, text: type === "keyDown" ? " " : undefined });
    await to("making-who"); await a.call("Input.insertText", { text: "ella" }); await a.enter();
    // Enter in this field adds the person, and doesn't make the group yet.
    await a.until("ella", "document.querySelectorAll('#making-people input:checked').length === 2 && document.activeElement.id === 'making-who' && document.activeElement.value === ''");
    await to("making-go"); await a.enter();
    await a.until("the end", "document.activeElement.id === 'making-open'");
    await a.enter();
    await a.until("the group", "location.hash.startsWith('#group-') && document.activeElement.id === 'body'");
    await b.row("Keys"); await c.row("cleo invites you");
    for (const t of [a, b, c]) await t.close();
  }],
  ),
  ...together(
  ["one tick is sent, two are read", async () => {
    const [moe, pam] = [await Tab.open(await profile()), await Tab.open(await profile(), { width: 390, height: 760, dark: true })];
    await moe.signUp("moe"); await pam.signUp("pam");
    const open = async (t, name) => { await t.eval(`location.hash = "${name}"`); await t.until("the conversation", `document.getElementById('peer').textContent === "${name}"`); };
    const shows = (what, expected) => moe.until(what, `JSON.stringify([...document.querySelectorAll("#messages .out .note")].map((n) => n.querySelector("use")?.getAttribute("href").slice(3) ?? null)) === '${JSON.stringify(expected)}'`);
    await open(moe, "pam");
    await moe.shot("empty");
    await moe.say("Hello Pam");
    await shows("one tick", ["sent"]);
    assert.match(await moe.eval("document.querySelector('#messages .out .note').textContent"), /\d Sent$/);
    // Pam reads it, but as long as Moe is a stranger he doesn't learn that.
    await open(pam, "moe");
    await pam.until("it is read", "document.querySelector('#messages .in') && !document.querySelector('.count')");
    await sleep(300);
    assert.deepEqual(await ticks(moe), ["sent"], "a stranger was told that it was read");
    await pam.say("Hello Moe");
    await shows("two ticks", ["read"]);
    assert.match(await moe.eval("document.querySelector('#messages .out .note').textContent"), /\d Read$/);
    await moe.shot("read");
    // Read up to the middle of a run: the time stands there too.
    await pam.eval("location.hash = ''");
    await pam.until("the list", "document.getElementById('people').checkVisibility()");
    await moe.say("One"); await moe.say("Two");
    await shows("the last one sent", ["read", null, "sent"]);
    // What doesn't get out has none, and a reload changes nothing about that.
    await moe.eval("WebSocket.prototype.send = () => {}");
    await moe.say("Three");
    await shows("no tick while it waits", ["read", null, null, null]);
    const { identifier } = await moe.call("Page.addScriptToEvaluateOnNewDocument", { source: "window.WebSocket = class { send() {} close() {} };" });
    await moe.call("Page.reload");
    await moe.until("a new page", "performance.now() < 4000 && document.querySelectorAll('#messages .waiting').length === 1");
    assert.deepEqual(await ticks(moe), [null], "a tick on what still waits");
    await moe.call("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    await moe.call("Page.reload");
    await shows("all of it sent", ["read", null, null, "sent"]);
    await open(pam, "moe");
    await shows("all of it read", ["read", null, null, "read"]);
    await pam.shot("phone-conversation-dark");
    await moe.close(); await pam.close();
  }],
  ["the page doesn't jump for whoever reads old messages, and only what is new moves", async () => {
    const roy = await Tab.open(await profile(), { width: 390, height: 760, before: "{ window.moved = []; const honest = Element.prototype.animate; Element.prototype.animate = function (...how) { if (this.closest('#messages')) moved.push(this.textContent); return honest.apply(this, how); }; }" });
    await roy.signUp("roy");
    const sam = await noBrowser("sam");
    await greet(roy, "sam");
    await sam.send("roy", Array.from({ length: 60 }, (_, i) => `Note ${i + 1}`));
    // What comes after the conversation is opened is news, and may move.
    await roy.row("Note 60");
    await roy.eval("location.hash = 'sam'");
    await roy.until("the newest", "[...document.querySelectorAll('#messages .body')].at(-1)?.textContent === 'Note 60'");
    const place = () => roy.eval("(() => { const s = document.getElementById('scroll'); return [s.scrollTop, s.scrollHeight - s.scrollTop - s.clientHeight < 2]; })()");
    assert.ok((await place())[1]);
    assert.deepEqual(await roy.eval("moved"), [], "a history moves");
    // At the end, what is new comes into view.
    sam.write();
    await roy.until("the sign of writing", "document.getElementById('writing').checkVisibility()");
    assert.ok((await place())[1], "the sign of writing is below what is seen");
    assert.equal(await roy.eval("document.getElementById('writing').ariaHidden"), "true");
    await roy.shot("phone-writing");
    await sam.send("roy", ["Here I am"]);
    await roy.until("the message", "[...document.querySelectorAll('#messages .body')].at(-1).textContent === 'Here I am'");
    assert.ok((await place())[1], "a new message is below what is seen");
    assert.ok(!(await roy.visible("#writing")));
    assert.deepEqual(await roy.eval("moved.filter((text) => !text.includes('Here I am'))"), []);
    assert.equal(await roy.eval("moved.length"), 1);
    // The field grows, and the end stays above it.
    await roy.type("#body", "One\nTwo\nThree\nFour");
    await roy.until("the end again", "(() => { const s = document.getElementById('scroll'); return s.scrollHeight - s.scrollTop - s.clientHeight < 2; })()");
    await roy.eval("document.getElementById('body').value = ''; document.getElementById('body').oninput()");
    // It also does when a keyboard opens after more than one line, or an answer comes, while that still rises.
    const end = "(() => { const s = document.getElementById('scroll'); return s.scrollHeight - s.scrollTop - s.clientHeight < 2 && !s.getAnimations({ subtree: true }).length; })()";
    await sleep(100);
    await roy.enter();
    await sleep(100);
    await sam.send("roy", ["An answer at once"]);
    await roy.until("the answer in sight", `[...document.querySelectorAll('#messages .body')].at(-1).textContent === 'An answer at once' && ${end}`);
    await roy.say("One more\nin two lines");
    await sleep(600);
    await roy.size([390, 440]);
    await roy.until("the end above the keyboard", end);
    await roy.size([390, 760]);
    // Further up, nothing moves under the eyes. The field has to have its height again first.
    await sleep(100);
    await roy.eval("document.getElementById('scroll').scrollTop = 400");
    sam.write();
    await roy.until("the sign again", "!document.getElementById('writing').hidden");
    assert.deepEqual(await place(), [400, false]);
    await sam.send("roy", ["And another"]);
    await roy.until("the message", "[...document.querySelectorAll('#messages .body')].at(-1).textContent === 'And another'");
    assert.deepEqual(await place(), [400, false]);
    for (const size of SIZES) { await roy.size(size); await roy.fits(`a conversation at ${size}`); await roy.shot(`conversation-${size[0]}`); }
    sam.leave();
    await roy.close();
  }],
  ["the beginning of a long conversation stays while new messages arrive", async () => {
    const vic = await Tab.open(await profile(), { width: 390, height: 760 });
    await vic.signUp("vic");
    const wes = await noBrowser("wes");
    await greet(vic, "wes");
    await wes.send("vic", Array.from({ length: 260 }, (_, i) => `Note ${i + 1}`));
    await vic.eval("location.hash = 'wes'");
    await vic.until("the newest", "[...document.querySelectorAll('#messages .body')].at(-1)?.textContent === 'Note 260'");
    // Up to where the conversation begins. What stood at the top of the screen stays there each time.
    const seen = () => vic.eval("(() => { const top = document.getElementById('scroll').getBoundingClientRect().top, e = [...document.querySelectorAll('#messages li')].find((e) => e.getBoundingClientRect().bottom > top + 1); return [e.querySelector('.body').textContent, Math.round(e.getBoundingClientRect().top - top)]; })()");
    while (await vic.visible("#earlier")) {
      const n = await vic.count("#messages li");
      const [before, after] = await vic.eval(`(async () => {
        const s = document.getElementById("scroll"), all = () => document.querySelectorAll("#messages li"), e = all()[3], top = () => Math.round(e.getBoundingClientRect().top);
        s.scrollTop = 250;
        const before = top();
        while (all().length === ${n}) await new Promise((r) => setTimeout(r, 5));
        return [before, top()];
      })()`);
      assert.ok(Math.abs(before - after) < 2, `the text moved from ${before} to ${after}`);
    }
    assert.deepEqual((await vic.texts("#messages .body")).slice(0, 3), ["Hello wes", "Note 1", "Note 2"]);
    await vic.eval("document.getElementById('scroll').scrollTop = 0");
    await sleep(100);
    const place = await seen();
    for (const body of ["News", "More news"]) {
      await wes.send("vic", [body]);
      await vic.until("the news", `[...document.querySelectorAll('#messages .body')].at(-1).textContent === '${body}'`);
    }
    assert.deepEqual(await seen(), place);
    wes.leave();
    await vic.close();
  }],
  ["a long history opens with its newest", async () => {
    const zed = await Tab.open(await profile(), { before: "{ window.said = []; const honest = WebSocket.prototype.send; WebSocket.prototype.send = function (m) { said.push(JSON.parse(m)); return honest.call(this, m); }; }" });
    await zed.signUp("zed");
    const amy = await noBrowser("amy");
    await greet(zed, "amy");
    await amy.send("zed", Array.from({ length: 2000 }, (_, i) => `Note ${i + 1}`));
    const asked = () => zed.eval("said.filter((m) => m.type === 'history')");
    await zed.eval("window.said = []");
    await zed.call("Page.reload");
    await zed.until("the count", "performance.now() < 8000 && document.querySelector('.count')?.textContent === '99+'");
    assert.deepEqual(await asked(), [], "asked for a history that nobody has opened");
    await zed.click("#talks a");
    await zed.until("the newest", "[...document.querySelectorAll('#messages .body')].at(-1)?.textContent === 'Note 2000'");
    await zed.ready();
    assert.deepEqual([await zed.count("#messages li"), (await asked()).length], [50, 1]);
    // Going up quickly brings the rest, each once.
    for (let n = 50; n < 400; n = await zed.count("#messages li")) { await zed.eval("document.getElementById('scroll').scrollTop = 0"); await zed.until("more", `document.querySelectorAll("#messages li").length > ${n}`); }
    const texts = await zed.texts("#messages .body");
    assert.deepEqual(texts, Array.from({ length: texts.length }, (_, i) => `Note ${2001 - texts.length + i}`));
    amy.leave();
    await zed.close();
  }],
  ["a conversation that begins on one device appears on the other", async () => {
    const mine = await profile(), desk = await Tab.open(mine);
    await desk.signUp("two_tabs");
    const other = await noBrowser("newcomer"), phone = await Tab.open(mine, { address: "/" });
    await phone.ready();
    await desk.eval("location.hash = 'newcomer'");
    await desk.say("First");
    await desk.say("Second");
    await phone.until("the conversation", "document.querySelector('#talks a')?.hash === '#newcomer' && document.querySelector('#talks .last').textContent === 'You: Second'");
    await phone.click("#talks a");
    await phone.until("both messages", "JSON.stringify([...document.querySelectorAll('#messages .body')].map((e) => e.textContent)) === '[\"First\",\"Second\"]'");
    assert.equal(await phone.count(".count"), 0);
    // And one that someone else begins.
    const third = await noBrowser("third_one");
    await third.send("two_tabs", ["Hello"]);
    for (const t of [desk, phone]) await t.until("the other one", "document.querySelector('.count')?.textContent === '1' && document.querySelectorAll('#talks li').length === 2");
    other.leave(); third.leave();
    await desk.close(); await phone.close();
  }],
  ["a press on a conversation counts, also when a message arrives before the finger is lifted", async () => {
    const xia = await Tab.open(await profile());
    await xia.signUp("xia");
    const yan = await noBrowser("yan");
    await yan.send("xia", ["First"]);
    await xia.until("the row", "document.querySelector('#talks .last')?.textContent === 'First'");
    const at = await xia.eval("(() => { const r = document.querySelector('#talks .last').getBoundingClientRect(); return { x: r.x + 10, y: r.y + r.height / 2 }; })()");
    await xia.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
    const mouse = (type) => xia.call("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
    await mouse("mousePressed");
    await yan.send("xia", ["Second"]);
    await xia.until("the second", "document.querySelector('#talks .last').textContent === 'Second'");
    await mouse("mouseReleased");
    await xia.until("the conversation", "document.getElementById('peer').textContent === 'yan'");
    yan.leave();
    await xia.close();
  }],
  ["someone whose last tab closes is shown offline", async () => {
    await ada.click("#talks a[href='#ben']");
    await ada.until("online", "document.getElementById('peer-status').textContent === 'Online'");
    await call("Target.closeTarget", { targetId: ben.targetId });
    await ada.until("offline", "document.getElementById('peer-status').textContent === 'Offline' && !document.querySelector('#talks .online')");
  }],
  ["a stranger's sixth message is refused with the reason, until there is an answer", async () => {
    const ivy = await Tab.open(await profile()), jay = await Tab.open(await profile());
    await ivy.signUp("ivy");
    await jay.signUp("jay");
    await ivy.eval("location.hash = 'jay'");
    await ivy.until("the conversation", "document.getElementById('peer').textContent === 'jay'");
    for (let i = 1; i <= 6; i++) await ivy.say(`Hello ${i}`);
    await ivy.until("the reason", "[...document.querySelectorAll('#messages li')].at(-1)?.innerText.includes('You can write more once jay has answered')");
    assert.deepEqual((await ticks(ivy)).slice(-1), [null], "a tick on a message that wasn't sent");
    await ivy.shot("no-reply-yet");
    await jay.until("five messages", "document.querySelector('.count')?.textContent === '5'");
    await jay.eval("location.hash = 'ivy'");
    await jay.until("the conversation", "document.getElementById('peer').textContent === 'ivy'");
    await jay.say("Hello Ivy");
    await ivy.until("the answer", "[...document.querySelectorAll('#messages .body')].some((e) => e.textContent === 'Hello Ivy')");
    await ivy.say("Hello 7");
    await jay.until("the seventh", "[...document.querySelectorAll('#messages .body')].at(-1)?.textContent === 'Hello 7'");
    for (const t of [ivy, jay]) await t.close();
  }],
  ["a selected part is answered", async () => {
    const [nora, omar] = await couple("nora", "omar");
    await omar.say("🎉 Bring bread and cheese");
    await nora.says(3, "🎉 Bring bread and cheese");
    await nora.eval(`(() => { const text = document.querySelector('#messages li[data-n="3"] .body').firstChild, start = text.data.indexOf("bread"); getSelection().setBaseAndExtent(text, start, text, start + 9); })()`);
    await nora.click('#messages li[data-n="3"] .reply');
    assert.deepEqual([await nora.text("#answering-who"), await nora.text("#answering-what"), await nora.eval("document.activeElement.id")], ["omar", "bread and", "body"]);
    await nora.shot("answering");
    await nora.say("I will");
    assert.deepEqual(await nora.eval("said.findLast((m) => m.type === 'send').quote"), { n: 3, from: 8, to: 17 });
    assert.ok(!(await nora.visible("#answering")));
    for (const t of [nora, omar]) await t.quotes(4, "bread and");
    assert.deepEqual([await nora.text('#messages li[data-n="4"] .quote b'), await omar.text('#messages li[data-n="4"] .quote b')], ["omar", "You"]);
    await nora.shot("quote");
    // Without a selection it is all of it.
    await omar.click('#messages li[data-n="4"] .reply');
    await omar.say("Thank you");
    await nora.quotes(5, "I will");
    await omar.edit(3, "Bring wine");
    for (const t of [nora, omar]) await t.quotes(4, "Bring wine");
    await omar.act(3, "delete");
    await omar.click("#remove-now");
    for (const t of [nora, omar]) await t.quotes(4, "This message was deleted");
    // Escape gives up the answer, and only that.
    await omar.type("#body", "Half a tho");
    await omar.click('#messages li[data-n="4"] .reply');
    await omar.key("Escape");
    assert.deepEqual([await omar.visible("#answering"), await omar.eval("document.getElementById('body').value")], [false, "Half a tho"]);
    await nora.close(); await omar.close();
  }],
  ["a press on what is answered goes there, however far back", async () => {
    const pia = await Tab.open(await profile(), { before: WATCHED, width: 390, height: 760 });
    await pia.signUp("pia");
    const quin = await noBrowser("quin");
    await greet(pia, "quin");
    await quin.send("pia", ["Where it began", ...Array.from({ length: 300 }, (_, i) => `Note ${i + 1}`)]);
    await quin.answer(2, "Remember this?");
    await pia.eval("location.hash = 'quin'");
    await pia.call("Page.reload");
    await pia.quotes(303, "Where it began");
    await pia.ready();
    assert.equal(await pia.count("#messages li"), 50, "loaded everything for one quote");
    await pia.click("#messages .quote");
    const seen = (n) => `(() => { const s = document.getElementById("scroll").getBoundingClientRect(), r = document.querySelector('#messages li[data-n="${n}"]')?.getBoundingClientRect(); return r && r.top >= s.top && r.bottom <= s.bottom; })()`;
    await pia.until("the message", seen(2));
    await pia.ready();
    assert.ok(await pia.eval(seen(2)), "it didn't stay in sight");
    assert.deepEqual((await pia.texts("#messages .body")).slice(0, 4), ["Hello quin", "Where it began", "Note 1", "Note 2"]);
    quin.leave();
    await pia.close();
  }],
  ["an edit is seen by both, and in the list, and deleting asks first", async () => {
    const [rita, seth] = await couple("rita", "seth");
    await rita.say("See you at fife");
    await seth.says(3, "See you at fife");
    // What was being written waits until the edit is done.
    await rita.type("#body", "And bring");
    await rita.act(3, "edit");
    assert.deepEqual([await rita.text("#answering-who"), await rita.eval("document.getElementById('body').value")], ["Edit your message", "See you at fife"]);
    await rita.eval("document.getElementById('body').select()");
    await rita.call("Input.insertText", { text: "See you at five" });
    await rita.shot("editing");
    await rita.enter();
    assert.equal(await rita.eval("document.getElementById('body').value"), "And bring");
    for (const t of [rita, seth]) await t.says(3, "See you at five");
    for (const t of [rita, seth]) assert.match(await t.text('#messages li[data-n="3"] .note'), /edited/);
    assert.match(await seth.eval(`document.querySelector('#messages li[data-n="3"] .edited').title`), /\d/);
    assert.deepEqual([await rita.text("#talks .last"), await seth.text("#talks .last")], ["You: See you at five", "See you at five"]);
    // The menu offers only what one may do.
    const offered = async (t, n) => { await t.click(`#messages li[data-n="${n}"] .more`); const all = await t.eval("[...document.querySelectorAll('#actions button')].filter((b) => b.checkVisibility()).map((b) => b.id)"); await t.shot("actions"); await t.key("Escape"); return all; };
    assert.deepEqual([await offered(rita, 3), await offered(rita, 2)], [["act-edit", "act-delete", "act-hide"], ["act-hide"]]);
    await rita.act(3, "delete");
    await rita.until("the question", "document.getElementById('remove').open");
    await rita.shot("remove");
    await rita.click("#remove .plain");
    assert.equal(await rita.text('#messages li[data-n="3"] .body'), "See you at five");
    await rita.act(3, "delete");
    await rita.click("#remove-now");
    for (const t of [rita, seth]) await t.says(3, "This message was deleted");
    for (const t of [rita, seth]) assert.equal(await t.text("#talks .last"), "This message was deleted");
    assert.deepEqual(await offered(rita, 3), ["act-hide"]);
    for (const t of [rita, seth]) { await t.call("Page.reload"); await t.ready(); await t.says(3, "This message was deleted"); }
    await rita.close(); await seth.close();
  }],
  ["what is deleted before it was read is no longer counted", async () => {
    const tess = await Tab.open(await profile());
    await tess.signUp("tess");
    const ulf = await noBrowser("ulf");
    await greet(tess, "ulf");
    await ulf.send("tess", ["One", "Two", "Three"]);
    const count = (n) => tess.until(`${n} unread`, `document.querySelector('.count')?.textContent === '${n}'`);
    await count(3);
    await ulf.erase(4);
    await count(2);
    await ulf.erase(2);
    await count(1);
    await tess.call("Page.reload");
    await count(1);
    ulf.leave();
    await tess.close();
  }],
  ["what I delete for myself is gone in all my tabs, and the other person still has it", async () => {
    const [vera, walt] = await couple("vera", "walt");
    await walt.say("A secret");
    await walt.say("Another one");
    await vera.says(4, "Another one");
    const { browserContextId } = (await call("Target.getTargetInfo", { targetId: vera.targetId })).targetInfo;
    const [other, away] = await Promise.all([1, 2].map(() => Tab.open(browserContextId, { before: WATCHED, address: "/#walt" })));
    for (const t of [other, away]) await t.says(4, "Another one");
    await away.cut(true);
    await vera.act(4, "hide");
    await vera.act(3, "hide");
    const shown = "[...document.querySelectorAll('#messages .body')].map((e) => e.textContent).join()";
    for (const t of [vera, other]) await t.until("it to go", `${shown} === "Hello,Hello yourself" && document.querySelector("#talks .last").textContent === "Hello yourself"`);
    assert.equal((await away.texts("#messages li")).length, 4);
    await away.cut(false);
    await away.until("it to go there too", `${shown} === "Hello,Hello yourself" && document.querySelector("#talks .last").textContent === "Hello yourself"`, 20_000);
    await vera.call("Page.reload");
    await vera.ready();
    await vera.until("the same", `${shown} === "Hello,Hello yourself" && document.querySelector("#talks .last").textContent === "Hello yourself"`);
    assert.deepEqual(await walt.texts("#messages .body"), ["Hello", "Hello yourself", "A secret", "Another one"]);
    for (const t of [vera, other, away, walt]) await t.close();
  }],
  ["the message I am answering or editing is deleted", async () => {
    const [xena, yuri] = await couple("xena", "yuri");
    await xena.say("Shall we?");
    await yuri.says(3, "Shall we?");
    await yuri.click('#messages li[data-n="3"] .reply');
    await yuri.type("#body", "Yes, let us");
    await xena.act(3, "delete");
    await xena.click("#remove-now");
    await yuri.until("the bar to say so", "document.getElementById('answering-what').textContent === 'This message was deleted'");
    assert.equal(await yuri.eval("document.getElementById('body').value"), "Yes, let us");
    await yuri.enter();
    await xena.says(5, "Yes, let us");
    assert.equal(await xena.count('#messages li[data-n="5"] .quote'), 0);
    // An edit has nowhere to go, so the text stays.
    const { browserContextId } = (await call("Target.getTargetInfo", { targetId: yuri.targetId })).targetInfo, phone = await Tab.open(browserContextId, { address: "/#xena" });
    await phone.says(5, "Yes, let us");
    await yuri.act(5, "edit");
    await yuri.call("Input.insertText", { text: ", at nine" });
    await phone.act(5, "delete");
    await phone.click("#remove-now");
    await yuri.until("the bar to say so", "document.getElementById('answering-what').textContent === 'This message was deleted'");
    await yuri.enter();
    await yuri.error("too-long", "Not changed. The message was deleted.");
    await yuri.shot("edit-refused");
    await yuri.key("Escape");
    assert.deepEqual([await yuri.eval("document.getElementById('body').value"), await yuri.visible("#answering")], ["Yes, let us, at nine", false]);
    for (const t of [xena, yuri, phone]) await t.close();
  }],
  ["an edit made offline arrives once, or says why not", async () => {
    const [zoe, abel] = await couple("zoe", "abel");
    await zoe.say("Tomorow");
    await zoe.say("Good bye");
    await abel.says(4, "Good bye");
    const { browserContextId } = (await call("Target.getTargetInfo", { targetId: zoe.targetId })).targetInfo, phone = await Tab.open(browserContextId, { address: "/#abel" });
    await phone.says(4, "Good bye");
    await zoe.cut(true);
    await zoe.edit(3, "Tomorrow");
    await zoe.edit(4, "Goodbye");
    await zoe.until("both to wait", "document.querySelectorAll('#messages .waiting').length === 2");
    assert.deepEqual((await zoe.texts("#messages .body")).slice(2), ["Tomorrow", "Goodbye"]);
    await phone.act(4, "delete");
    await phone.click("#remove-now");
    await abel.says(4, "This message was deleted");
    await zoe.cut(false);
    await zoe.until("the reason", "document.getElementById('status').textContent === 'Not changed. The message was deleted.'", 40_000);
    await zoe.says(4, "This message was deleted");
    assert.equal(await zoe.eval("document.getElementById('body').value"), "Goodbye", "what was written is lost");
    for (const t of [zoe, abel, phone]) await t.says(3, "Tomorrow");
    // 4 messages, the deletion, and one edit.
    assert.equal(await abel.count("#messages li"), 4);
    await zoe.eval("document.getElementById('body').value = ''; document.getElementById('body').oninput()");
    await zoe.say("Next");
    await abel.says(7, "Next");
    for (const t of [zoe, abel, phone]) await t.close();
  }],
  ["a message is edited by keyboard alone, and by touch", async () => {
    const [bea, carl] = await couple("bea", "carl", { width: 390, height: 760 });
    await bea.say("First");
    await bea.say("Second");
    await carl.says(4, "Second");
    // Carl can have it before Bea's own page knows its number, and only then can it be edited.
    await bea.says(4, "Second");
    const at = () => bea.eval("[document.activeElement.closest('#messages li')?.dataset.n, document.activeElement.className]"), field = () => bea.eval("[document.activeElement.id, document.getElementById('body').value]");
    await bea.eval("document.getElementById('body').focus()");
    await bea.key("Tab", true);
    assert.deepEqual(await at(), ["4", "round more"]);
    await bea.key("ArrowUp");
    assert.deepEqual(await at(), ["3", "round more"]);
    await bea.enter();
    assert.equal(await bea.eval("document.activeElement.id"), "act-edit");
    await bea.key("Escape");
    assert.deepEqual(await at(), ["3", "round more"]);
    await bea.enter();
    await bea.enter();
    assert.deepEqual(await field(), ["body", "First"]);
    await bea.key("Escape");
    assert.deepEqual([await at(), await bea.visible("#answering")], [["3", "round more"], false]);
    await bea.enter();
    await bea.enter();
    await bea.call("Input.insertText", { text: " of all" });
    await bea.enter();
    await carl.says(3, "First of all");
    // One stop for all messages, or the way to the field would be as long as the conversation.
    assert.equal(await bea.eval("document.querySelectorAll('#messages .more:not([tabindex=\"-1\"])').length"), 1);
    // On a phone a tap shows the buttons, and pulling a message answers it.
    await carl.call("Emulation.setTouchEmulationEnabled", { enabled: true });
    const touch = async (n, ...ways) => {
      const p = await carl.eval(`(() => { const r = document.querySelector('#messages li[data-n="${n}"] p').getBoundingClientRect(); return { x: r.x + 20, y: r.y + r.height / 2 }; })()`);
      await carl.call("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [p] });
      for (const dx of ways) await carl.call("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: p.x + dx, y: p.y }] });
      await carl.call("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    await touch(4);
    await carl.until("the buttons", `getComputedStyle(document.querySelector('#messages li[data-n="4"] .tools')).opacity === "1"`);
    await touch(3, 20, 40, 60);
    await carl.until("the answer to begin", "document.getElementById('answering-what').textContent === 'First of all'");
    for (const size of [...SIZES, [1280, 800]]) { await bea.size(size); await bea.fits(`tools at ${size}`); }
    await bea.close(); await carl.close();
  }],
  ["nothing is pushed out of the list", async () => {
    const una = await Tab.open(await profile(), { width: 320, height: 568 }), long = "a_name_as_long_as_a_name_can_be_";
    assert.equal(long.length, 32);
    await una.signUp("una");
    const [talker, wordy, gone] = await Promise.all(["talker", long, "gone"].map((name) => noBrowser(name)));
    await greet(una, "talker");
    await Promise.all([talker.send("una", Array.from({ length: 450 }, (_, i) => `Note ${i + 1}`)), wordy.send("una", ["Unbreakable".repeat(20)]), gone.send("una", ["Bye"])]);
    assert.equal(await gone.remove(), 204);
    await una.call("Page.reload");
    await una.until("all of them", "document.querySelectorAll('#talks li').length === 3 && [...document.querySelectorAll('.count')].some((e) => e.textContent === '99+') && document.querySelector('#talks').textContent.includes('Deleted account')");
    // A long name goes on inside of the element that cuts it off, which is what counts.
    const over = () => una.eval(`(() => { const list = document.getElementById("talks").getBoundingClientRect(); return [...document.querySelectorAll("#talks li *")].filter((e) => !e.closest(".sr, bdi") && e.getBoundingClientRect().width).filter((e) => { const r = e.getBoundingClientRect(); return r.left < list.left || r.right > list.right; }).map((e) => e.outerHTML.slice(0, 80)); })()`);
    for (const size of [[320, 568], [390, 760], [768, 1024], [844, 390]]) {
      await una.size(size);
      assert.deepEqual(await over(), [], `at ${size}`);
      await una.fits(`the list at ${size}`);
      await una.shot(`list-${size[0]}`);
    }
    await una.size([320, 568]);
    assert.deepEqual(await una.eval("[...document.querySelectorAll('#talks a')].map((a) => { const n = a.querySelector('strong').textContent, f = a.querySelector('.face'); return [n, f.textContent, f.ariaHidden]; })").then((all) => all.sort()), [["Deleted account", "", "true"], [long, "a", "true"], ["talker (online)", "t", "true"]]);
    await una.click(`#talks a[href='#${long}']`);
    await una.until("the conversation", `document.getElementById('peer').textContent === '${long}'`);
    await una.fits("a conversation with a long name");
    await una.shot("long-name");
    for (const person of [talker, wordy]) person.leave();
    // The widest name there can be, wherever a sentence holds one.
    const wide = "w".repeat(32), inside = (id) => una.eval(`(() => { const e = document.getElementById("${id}"); return e.scrollWidth <= e.clientWidth; })()`);
    await una.size([320, 568]);
    await una.eval("location.hash = ''");
    await una.type("#find-name", wide);
    await una.enter();
    await una.error("find-error", "Nobody here");
    await una.fits("a name that nobody has");
    await una.eval("document.getElementById('find').reset()");
    const quiet = await noBrowser(wide);
    await una.eval(`location.hash = "${wide}"`);
    await una.until("the conversation", `document.getElementById("peer").textContent === "${wide}"`);
    for (let n = 1; n < 7; n++) await una.say(`${n}`);
    await una.until("the refusal", "document.querySelector('#messages .failed')");
    assert.ok(await inside("scroll"), "a refused message makes the conversation scroll sideways");
    await una.shot("refused-wide");
    quiet.leave();
    await una.eval("location.hash = ''");
    // These two are only said on a server with email.
    for (const [window, id, part] of [["settings", "password-done", "password"], ["link", "link-text"]]) {
      await una.eval(`document.getElementById("${window}").showModal(); document.getElementById("${id}").textContent = "It belongs to ${wide} now."`);
      if (part) await una.eval(`document.querySelector("[data-part=${part}]").open = true`);
      assert.ok(await inside(window), `a wide name makes the window ${window} scroll sideways`);
      await una.eval(`document.getElementById("${window}").close()`);
    }
    await una.close();
  }],
  ),
  ["a tab that was away has no hole", async () => {
    const tab = await Tab.open(await profile(), { before: WATCHED });
    await tab.signUp("away");
    const kim = await noBrowser("kim");
    await greet(tab, "kim");
    await kim.send("away", ["Note 1"]);
    await tab.eval("location.hash = 'kim'");
    await tab.until("the first", "[...document.querySelectorAll('#messages .body')].at(-1)?.textContent === 'Note 1'");
    let sent = 1;
    // A few are asked for by their numbers. After many, the page begins again with the newest.
    for (const more of [30, 3000]) {
      // The page tries again after a quarter of a second at the earliest.
      await tab.eval("new Promise((done) => { const line = sockets.find((s) => s.readyState === 1); line.addEventListener('close', () => done()); line.close(); })");
      await tab.call("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      await tab.until("the notice", "document.getElementById('status').textContent.startsWith('Not connected')");
      await kim.send("away", Array.from({ length: more }, (_, i) => `Note ${sent + i + 1}`));
      sent += more;
      await tab.call("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      await tab.until("the newest", `[...document.querySelectorAll('#messages .body')].at(-1)?.textContent === 'Note ${sent}'`, 40_000);
      await tab.ready();
    }
    assert.equal(await tab.count("#messages li"), 50);
    while (await tab.visible("#earlier")) { const n = await tab.count("#messages li"); await tab.eval("document.getElementById('earlier').click()"); await tab.until("more", `document.querySelectorAll("#messages li").length > ${n}`); }
    assert.deepEqual(await tab.texts("#messages .body"), ["Hello kim", ...Array.from({ length: sent }, (_, i) => `Note ${i + 1}`)]);
    kim.leave();
    await tab.close();
  }],
  ["a page that is too old says so", async () => {
    const tab = await Tab.open(await profile());
    await tab.signUp("old");
    await tab.call("Page.addScriptToEvaluateOnNewDocument", { source: "{ const honest = window.fetch; window.fetch = async (to, how) => { const r = await honest(to, how); return to === '/me' && r.ok ? Response.json({ ...(await r.json()), protocol: 3 }) : r; }; }" });
    await tab.call("Page.reload");
    await tab.until("the notice", "performance.now() < 8000 && document.getElementById('status').textContent === 'There is a new version of this page. Reload it.'");
    // What is written now waits for that.
    (await noBrowser("newer")).leave();
    await tab.eval("location.hash = 'newer'");
    await tab.say("Hello from an old page");
    await tab.until("it waits", "document.querySelectorAll('#messages .waiting').length === 1");
    await tab.close();
  }],
  ["a slow network has ten seconds to connect and ten more to answer", async () => {
    const tab = await Tab.open(await profile());
    // The page's own chat with its clock ten times as fast, and connections that open and answer when we say.
    const ends = await tab.eval(`(async () => {
      const { Chat } = await import("/chat.js");
      const later = window.setTimeout, plans = [[800, 800], [800, null], [null, null]], ends = [];
      window.setTimeout = (what, ms) => later(what, ms / 10);
      window.fetch = async () => Response.json({ username: "slow", protocol: 2 });
      window.WebSocket = class {
        constructor() {
          this.n = ends.push(null) - 1;
          this.from = performance.now();
          const [opens, answers] = plans[this.n] ?? [null, null];
          if (opens) later(() => {
            this.onopen?.();
            if (answers) later(() => this.onmessage?.({ data: '{"type":"sync_done","last":0,"more":false}' }), answers);
          }, opens);
        }
        send() {}
        close() { ends[this.n] = performance.now() - this.from; }
      };
      const chats = plans.map(() => new Chat("slow", { changed() {}, ended() {} }));
      await new Promise((done) => later(done, 2_300));
      const live = chats[0].live, seen = ends.slice(0, plans.length);
      for (const chat of chats) chat.stop();
      return { live, seen };
    })()`);
    assert.deepEqual([ends.live, ends.seen[0]], [true, null], "cut off although each step took only eight seconds");
    assert.ok(ends.seen[1] >= 1_790 && ends.seen[1] < 2_300, `connected but never answered: ended after ${ends.seen[1]} ms`);
    assert.ok(ends.seen[2] >= 990 && ends.seen[2] < 1_500, `never connected: ended after ${ends.seen[2]} ms`);
    await tab.close();
  }],
  ["the page may run WebAssembly, and still turns no text into code", async () => {
    // Chrome lets its debugger past the page's policy unless told not to.
    const run = async (expression) => (await ada.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, allowUnsafeEvalBlockedByCSP: false })).result.value;
    assert.equal(await run("WebAssembly.instantiate(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)).then(() => 'ran', String)"), "ran");
    assert.equal(await run("try { new Function('return 1')() } catch (e) { e.name }"), "EvalError");
  }],
  ["no password and no key is in the database or its log", () => nothingSecret("ada", ["ada", "I can bring cheese too."], 1, 5)],
  ["the server's log tells of failures and changes, and holds nothing secret", async () => {
    logTells("account created, ada, 10.0.0.", "wrong password, an unknown name, 10.0.0.");
    const { cookies } = await call("Storage.getCookies", { browserContextId: adaProfile });
    assert.deepEqual(cookies.map((c) => c.name).sort(), ["device", "session"]);
    for (const c of cookies) assert.ok(c.httpOnly && c.sameSite === "Lax" && !serverLog.includes(c.value), c.name);
  }],
  ["nothing went wrong unseen", nothingUnseen],
];

/** Someone who only writes. Nobody logs in as them, so their keys can be made up. */
async function noBrowser(username) {
  const secret = "ab".repeat(32), sealed_key = "cd".repeat(60), headers = { "Content-Type": "application/json", "X-Forwarded-For": `10.0.0.${++addresses}` };
  const made = await fetch(`${site}/register`, { method: "POST", headers, body: JSON.stringify({ username, password: { salt: "ef".repeat(16), memory_kib: 65536, passes: 3, secret, sealed_key }, recovery: { secret, sealed_key } }) });
  const cookie = made.headers.get("set-cookie").split(";")[0];
  let acks = 0, live = false, conversation;
  const connect = async () => {
    const ws = new WebSocket(`${site.replace("http", "ws")}/ws?protocol=2`, { headers: { cookie } });
    ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.type === "ack") acks++; if (m.type === "sync_done") live = true; conversation = m.conversation ?? conversation; };
    await new Promise((done) => { ws.onopen = done; });
    return ws;
  };
  const ws = await connect();
  ws.send(JSON.stringify({ type: "sync", after: 0 }));
  await until(`${username} to be online`, () => live);
  return {
    async send(to, bodies) {
      // One connection may send 500 at once, and after that only a few a second.
      for (let i = 0; i < bodies.length; i += 450) {
        const some = bodies.slice(i, i + 450), all = acks + some.length, line = bodies.length > 450 ? await connect() : ws;
        for (const body of some) line.send(JSON.stringify({ type: "send", client_id: crypto.randomUUID(), to, body }));
        await until(`${some.length} acks`, () => acks === all);
        if (line !== ws) line.close();
      }
    },
    async answer(n, body) { const all = acks + 1; ws.send(JSON.stringify({ type: "send", client_id: crypto.randomUUID(), conversation, body, quote: { n, from: 0, to: 0 } })); await until("the ack", () => acks === all); },
    async erase(n) { const all = acks + 1; ws.send(JSON.stringify({ type: "delete", client_id: crypto.randomUUID(), conversation, n })); await until("the ack", () => acks === all); },
    remove: () => fetch(`${site}/delete`, { method: "POST", headers: { ...headers, cookie }, body: JSON.stringify({ secret }) }).then((r) => r.status),
    /** In the conversation that something last happened in. */
    write: () => ws.send(JSON.stringify({ type: "typing", conversation })),
    leave: () => ws.close(),
  };
}
/** Writes to someone first, so that they are no stranger, without opening the conversation. */
const greet = (tab, to) => tab.eval(`new Promise((done) => { const ws = new WebSocket("/ws?protocol=2"); ws.onopen = () => ws.send(JSON.stringify({ type: "send", client_id: "to-${to}", to: "${to}", body: "Hello ${to}" })); ws.onmessage = ({ data }) => { if (JSON.parse(data).type === "ack") { ws.close(); done(); } }; })`);

/** For each of my messages the tick it has: "sent", "read" or null. */
const ticks = (tab) => tab.eval('[...document.querySelectorAll("#messages .out .note")].map((n) => n.querySelector("use")?.getAttribute("href").slice(3) ?? null)');

/** That no password and no key is in the database. `there` is what must be, or this would look in the wrong place. */
async function nothingSecret(username, there, accounts, keys) {
  const found = databaseSearch(), hexOrRaw = found.either;
  const start = (username) => fetch(`${site}/login/start`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username }) }).then((r) => r.json());
  await prepare(wasmUrl);
  const settings = await start(username);
  assert.ok(there.every((words) => found(words)) && hexOrRaw(settings.salt));
  for (const p of [PASSWORD, NEW_PASSWORD, "short but longer now"]) assert.ok(!found(p), "a password");
  for (const p of [PASSWORD, NEW_PASSWORD]) assert.ok(!hexOrRaw((await fromPassword(p, settings)).secret), "a login secret");
  assert.equal(accountKeys.length, accounts);
  for (const k of accountKeys) assert.ok(!hexOrRaw(k), "an account key");
  assert.ok(recoveryKeys.length >= keys, `${recoveryKeys.length} recovery keys`);
  for (const k of recoveryKeys) assert.ok(!found(k) && !found(k.replaceAll("-", "")) && !hexOrRaw((await fromRecoveryKey(k)).secret), "a recovery key or its secret");
}
function logTells(...events) {
  for (const what of events) assert.ok(serverLog.includes(`security: ${what}`), what);
  for (const p of [PASSWORD, NEW_PASSWORD, ...accountKeys, ...recoveryKeys]) assert.ok(!serverLog.includes(p));
}

async function nothingUnseen() {
    assert.deepEqual(serverLog.split("\n").filter((line) => line && !line.startsWith("security: ")), []);
    for (const t of tabs.values()) assert.deepEqual(t.problems, []);
    const res = await fetch(site);
    assert.match(res.headers.get("content-security-policy"), /script-src 'self'/);
    assert.equal((await fetch(`${site}/chat.db`)).status, 404);
}

/** The token of the next email of this kind. */
async function link(to, subject, kind) {
  const token = linkOf(await mailbox.next(to, subject), kind);
  links.push(token);
  return token;
}
const dialog = "document.getElementById('link')";
const post = (path, body, headers) => fetch(site + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
const gia = { sub: "1001", email: "gia@gmail.com" };
const emailChecks = [
  ["nobody gets further than their inbox until the link is opened and clicked", async () => {
    adaProfile = await profile();
    ada = await Tab.open(adaProfile);
    await ada.click("#switch");
    await sleep(shots ? 1800 : 0);
    await ada.shot("email-sign-up");
    await ada.type("#email", "ada at home");
    await ada.type("#username", "ada");
    await ada.type("#password", PASSWORD);
    await ada.click("#enter");
    await ada.error("account-error", "isn’t an email address");
    assert.equal(await ada.eval("document.getElementById('email').required"), true);
    await ada.eval("document.getElementById('account').reset()");
    await ada.click("#switch");
    await ada.signUp("ada", PASSWORD, "Ada@example.org");
    assert.ok(await ada.visible("#inbox") && !(await ada.visible("#account")) && !(await ada.visible("#app")));
    await ada.shot("email-inbox");
    // Loading the page again leads back here.
    await ada.call("Page.reload");
    await ada.until("a new page", "performance.now() < 4000 && document.getElementById('inbox').checkVisibility()");
    await ada.error("inbox-text", "an email to ada@example.org");
    accountKeys.push(await ada.accountKey("ada"));
    assert.deepEqual(await ada.eval("fetch('/email').then((r) => r.json()).then(({ email, asked }) => ({ email, asked }))"), { email: "", asked: "ada@example.org" });
    const token = await link("ada@example.org", "Confirm", "confirm");
    await ada.eval(`location.hash = "confirm=${token}"`);
    await ada.until("the question", `${dialog}.open`);
    assert.equal(await ada.eval("location.hash"), "", "the token stayed in the address");
    await ada.shot("email-confirm");
    await sleep(200);
    assert.deepEqual(await ada.eval("fetch('/email').then((r) => r.json()).then(({ email, asked }) => ({ email, asked }))"), { email: "", asked: "ada@example.org" }, "opening the link was enough");
    await ada.click("#link-go");
    await ada.until("the answer", "document.getElementById('link-text').textContent === 'It belongs to the account ada now.'");
    await ada.click("#link-close");
    await ada.ready();
    assert.ok(!(await ada.visible("#door")));
    await ada.menu("settings-open");
    await ada.until("the address", "document.getElementById('email-now').textContent === 'ada@example.org'");
    await ada.shot("email-settings");
    await ada.click("#settings-close");
  }],
  ["the address logs in as well, and opens the same account key", async () => {
    const t = await Tab.open(await profile());
    await t.account("ADA@example.org", PASSWORD);
    await t.ready();
    assert.equal(await t.text("#me"), "ada");
    assert.equal(await t.accountKey("ada"), accountKeys[0]);
    await t.close();
  }],
  ["a mistyped address can be corrected, and the page goes on once the link is opened on a phone", async () => {
    benProfile = await profile();
    ben = await Tab.open(benProfile, { width: 390, height: 760 });
    await ben.signUp("ben", PASSWORD, "bne@example.org");
    const wrong = await link("bne@example.org", "Confirm", "confirm");
    await ben.click("#inbox-again");
    await ben.error("inbox-done", "Another link is on its way");
    await link("bne@example.org", "Confirm", "confirm");
    await ben.click("#inbox-other");
    await ben.type("#inbox-email", "ben at home");
    await ben.type("#inbox-password", PASSWORD);
    await ben.click("#inbox-send");
    await ben.error("inbox-error", "isn’t an email address");
    await ben.shot("email-inbox-change");
    assert.ok(await ben.eval("document.documentElement.scrollWidth <= innerWidth"), "the page scrolls sideways");
    await ben.eval("document.getElementById('inbox-email').value = document.getElementById('inbox-password').value = ''");
    await ben.type("#inbox-email", "ben@example.org");
    await ben.type("#inbox-password", "not my password");
    await ben.click("#inbox-send");
    await ben.error("inbox-error", "isn’t your password");
    await ben.eval("document.getElementById('inbox-password').value = ''");
    await ben.type("#inbox-password", PASSWORD);
    await ben.click("#inbox-send");
    await ben.error("inbox-text", "an email to ben@example.org");
    const phone = await Tab.open(await profile(), { width: 390, height: 760, address: `/#confirm=${wrong}` });
    await phone.until("the question", `${dialog}.open`);
    await phone.click("#link-go");
    await phone.error("link-error", "no longer works");
    await phone.click("#link-close");
    await phone.eval(`location.hash = "confirm=${await link("ben@example.org", "Confirm", "confirm")}"`);
    await phone.until("the question", `${dialog}.open`);
    await phone.click("#link-go");
    await phone.until("the answer", "document.getElementById('link-text').textContent.includes('the account ben now')");
    await ben.ready();
    assert.equal(await ben.eval("document.getElementById('inbox-password').value"), "", "the password stayed in the page");
    await phone.close();
  }],
  ["forgot the password, lost the recovery key, and on a new computer: a link gives a new password and a new account key", async () => {
    const t = await Tab.open(await profile(), { width: 390, height: 760 });
    await t.click("#forgot");
    assert.ok(!(await t.visible("#recovery-key")) && !(await t.visible("#password")) && !(await t.visible("#password-show")), "asks for more than a name");
    await t.click("#by-key");
    assert.ok(await t.visible("#recovery-key") && await t.visible("#key-hint") && await t.visible("#password"));
    await t.shot("email-by-key");
    await t.click("#by-mail");
    await t.type("#username", "Ben");
    await t.shot("email-ask");
    await t.click("#enter");
    await t.error("account-done", "a link is on its way");
    const token = await link("ben@example.org", "new password", "reset");
    const old = await ben.accountKey("ben");
    accountKeys.push(old);
    const other = await Tab.open(await profile(), { width: 390, height: 760, address: `/#reset=${token}` });
    await other.until("whose it is", "document.getElementById('link-name').value === 'ben' && document.getElementById('link-new').checkVisibility()");
    assert.equal(await other.eval("location.hash"), "#log-in", "the token stayed in the address");
    assert.ok(await other.visible("#account"), "nothing behind the window");
    await other.type("#link-password", "short");
    await other.click("#link-go");
    await other.error("link-error", "at least 8");
    await other.eval("document.getElementById('link-password').value = ''");
    await other.type("#link-password", NEW_PASSWORD);
    assert.ok(await other.eval(`document.documentElement.scrollWidth <= innerWidth && ${dialog}.scrollWidth <= ${dialog}.clientWidth`), "the page scrolls sideways");
    await other.shot("email-reset");
    await other.click("#link-go");
    // Whoever doesn't keep the new recovery key changes nothing, and can go on.
    await other.until("the recovery key", "document.getElementById('recovery').open");
    await other.click("#recovery-cancel");
    await other.until("the form again", "!document.getElementById('recovery').open && !document.getElementById('link-go').disabled");
    assert.equal(await ben.eval("fetch('/me').then((r) => r.status)"), 200);
    await other.click("#link-go");
    await other.saveKey();
    await other.ready();
    assert.equal(await other.text("#me"), "ben");
    const now = await other.accountKey("ben");
    accountKeys.push(now);
    assert.notEqual(now, old, "the server knew the account key");
    assert.equal(await other.eval("import('/keys.js').then((k) => k.kept('ben')).then((k) => k.version)"), 2);
    // Everyone else is out, and the owner was told.
    await ben.until("the door", "!document.getElementById('door').hidden");
    await mailbox.next("ben@example.org", "was changed");
    await ben.account("ben", PASSWORD);
    await ben.error("account-error", "match");
    await ben.eval("document.getElementById('password').value = ''");
    await ben.type("#password", NEW_PASSWORD);
    await ben.click("#enter");
    await ben.ready();
    assert.equal(await ben.accountKey("ben"), now);
    // The link is used up.
    await t.eval(`location.hash = "reset=${token}"`);
    await t.error("link-error", "no longer works");
    assert.ok(!(await t.visible("#link-go")));
    await t.shot("email-dead-link");
    await t.close(); await other.close();
  }],
  ["lost both but still logged in: a link in that browser keeps the account key", async () => {
    const before = await ada.accountKey("ada");
    // A second tab of the same person, with something in the conversation.
    await ada.eval("location.hash = 'ben'");
    await ada.until("the conversation", "document.getElementById('peer').textContent === 'ben'");
    await ada.say("Before the reset");
    await ada.until("the ack", "document.querySelector('#messages .out:not(.waiting)')");
    await ada.eval("fetch('/forgot', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{\"username\":\"ada@example.org\"}' }).then((r) => r.status)");
    const token = await link("ada@example.org", "new password", "reset");
    await ada.eval(`location.hash = "reset=${token}"`);
    await ada.until("whose it is", "document.getElementById('link-name').value === 'ada'");
    assert.equal(await ada.eval("location.hash"), "#ben");
    await ada.type("#link-password", NEW_PASSWORD);
    await ada.click("#link-go");
    await ada.saveKey();
    await ada.until("the end of the form", `!${dialog}.open`);
    await ada.ready();
    await ada.until("the conversations", "document.querySelectorAll('#talks li').length === 1");
    assert.equal(await ada.accountKey("ada"), before, "the old messages would be lost");
    assert.equal(await ada.eval("import('/keys.js').then((k) => k.kept('ada')).then((k) => k.version)"), 1);
    const t = await Tab.open(await profile());
    await t.account("ada@example.org", NEW_PASSWORD);
    await t.ready();
    assert.equal(await t.accountKey("ada"), before);
    await t.close();
  }],
  ["an owner locked out by strangers gets back in with a link", async () => {
    const t = await Tab.open(await profile());
    const strangers = async (from) => { for (let i = 0; i < 40; i++) await post("/login", { username: "ada", secret: "ab".repeat(32) }, { "X-Forwarded-For": `10.7.${from}.${i}` }); };
    await strangers(0);
    await t.account("ada", NEW_PASSWORD);
    await t.error("account-error", "Too many attempts");
    await t.until("the way out", "document.getElementById('locked-way').checkVisibility()");
    await t.shot("email-locked-out");
    await t.click("#locked");
    await t.error("account-done", "a link is on its way");
    await t.eval(`location.hash = "device=${await link("ada@example.org", "Log in", "device")}"`);
    await t.until("the question", `${dialog}.open`);
    await t.click("#link-go");
    await t.error("account-done", "try your password now");
    assert.equal(await t.eval("document.getElementById('username').value"), "ada");
    assert.equal(await t.eval("fetch('/me').then((r) => r.status)"), 401, "the link alone logged in");
    await t.eval("document.getElementById('password').value = ''");
    await t.type("#password", "not my password");
    await t.click("#enter");
    await t.error("account-error", "match");
    await t.eval("document.getElementById('password').value = ''");
    await t.type("#password", NEW_PASSWORD);
    await t.click("#enter");
    await t.ready();
    // From the same address without the link, it is still closed.
    const start = await (await post("/login/start", { username: "ada" })).json();
    await prepare(wasmUrl);
    const { secret } = await fromPassword(NEW_PASSWORD, start);
    await strangers(1);
    assert.equal((await post("/login", { username: "ada", secret }, { "X-Forwarded-For": "10.8.0.1" })).status, 429);
    await t.close();
  }],
  ["an address can be changed, every session hears of it, and the old one no longer logs in", async () => {
    await ben.menu("settings-open");
    await ben.until("the address", "document.getElementById('email-now').textContent.includes('ben@example.org')");
    await ben.part("email");
    await ben.type("#email-password", NEW_PASSWORD);
    await ben.type("#new-email", "benjamin@example.org");
    await ben.click("#change-email");
    await ben.error("email-done", "We sent a link to benjamin@example.org");
    assert.ok(await ben.eval("(() => { const r = document.getElementById('email-done').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()"), "the answer is out of sight");
    await ben.click("#settings-close");
    assert.equal((await post("/email/confirm", { token: await link("benjamin@example.org", "Confirm", "confirm") })).status, 200);
    await ben.error("status", "email address of your account was changed");
    await ben.until("the new address", "document.getElementById('email-now').textContent.includes('benjamin@example.org')");
    await mailbox.next("ben@example.org", "was changed");
    const t = await Tab.open(await profile());
    await t.account("ben@example.org", NEW_PASSWORD);
    await t.error("account-error", "match");
    await t.close();
  }],
  ...together(
  ["someone new comes from Google, chooses a name and chats, with no password and no link", async () => {
    const t = await Tab.open(await profile(), { width: 390, height: 760 });
    await t.shot("google-door");
    // First they say no there.
    await t.click("#google");
    await t.error("account-error", "didn’t confirm who you are");
    assert.equal(await t.eval("location.hash + location.search"), "#log-in");
    t.person = gia;
    await t.click("#google");
    await t.error("hint", "Google says you are gia@gmail.com");
    // Looking at the front page doesn't lose who they are.
    await t.click("#home");
    await t.until("the front page", "document.getElementById('try').checkVisibility()");
    await t.still();
    await t.click("#login-open");
    await t.until("the form", "document.getElementById('account').checkVisibility()");
    await t.still();
    await t.error("hint", "Google says you are gia@gmail.com");
    assert.ok(!(await t.visible("#password")) && !(await t.visible("#email")) && !(await t.visible("#google")));
    await t.type("#username", "Gia");
    await t.shot("google-join");
    assert.ok(await t.eval("document.documentElement.scrollWidth <= innerWidth"), "the page scrolls sideways");
    await t.click("#enter");
    await t.saveKey();
    await t.ready();
    assert.equal(await t.text("#me"), "gia");
    accountKeys.push(await t.accountKey("gia"));
    await t.menu("settings-open");
    await t.until("the ways in", "!document.getElementById('no-password').hidden");
    assert.deepEqual(await t.eval("[...document.querySelectorAll('#settings [data-part]')].filter((p) => p.checkVisibility()).map((p) => p.dataset.part)"), ["password", "sessions", "delete"], "offers what needs a password");
    await t.part("password");
    assert.ok(!(await t.visible("#old-password")));
    await t.shot("google-account");
    await t.click("#ask-password");
    const token = await link("gia@gmail.com", "new password", "reset");
    await t.click("#settings-close");
    // A first password, in this browser, keeps the account key.
    await t.eval(`location.hash = "reset=${token}"`);
    await t.until("whose it is", "document.getElementById('link-name').value === 'gia' && document.getElementById('link-new').checkVisibility()");
    await t.type("#link-password", PASSWORD);
    await t.click("#link-go");
    await t.saveKey();
    await t.until("the end of it", `!${dialog}.open`);
    await t.ready();
    assert.equal(await t.accountKey("gia"), accountKeys.at(-1));
    await t.close();
    // On another computer, both ways lead in.
    const other = await Tab.open(await profile());
    other.person = { ...gia, email: "gia.new@gmail.com" };
    await other.click("#google");
    await other.ready();
    assert.equal(await other.text("#me"), "gia");
    await other.menu("logout");
    await other.until("the door", "!document.getElementById('door').hidden");
    await other.account("gia", PASSWORD);
    await other.ready();
    assert.equal(await other.accountKey("gia"), accountKeys.at(-1));
    await other.close();
  }],
  ["someone with an account connects Google after giving the password, and can take it back", async () => {
    const t = await Tab.open(await profile());
    await t.signUp("hal", PASSWORD, "hal@gmail.com");
    t.person = { sub: "2002", email: "hal@gmail.com" };
    const phone = await Tab.open(await profile(), { address: `/#confirm=${await link("hal@gmail.com", "Confirm", "confirm")}` });
    await phone.until("the question", `${dialog}.open`);
    await phone.click("#link-go");
    await t.ready();
    await phone.until("the answer", "document.getElementById('link-text').textContent.includes('hal')");
    await phone.click("#link-close");
    phone.person = t.person;
    await phone.click("#google");
    await phone.error("account-error", "already have an account with this email address");
    await phone.shot("google-in-use");
    await t.menu("settings-open");
    await t.until("the button", "document.getElementById('change-google').textContent === 'Connect Google'");
    await t.part("google");
    await t.type("#google-password", "not my password");
    await t.click("#change-google");
    await t.error("google-error", "isn’t your current password");
    assert.equal(t.visits, undefined, "Google was asked without the password");
    await t.eval("document.getElementById('google-password').value = ''");
    await t.type("#google-password", PASSWORD);
    await t.click("#change-google");
    await t.error("google-done", "Google is connected");
    assert.deepEqual([await t.visible("#google-done"), await t.eval("sessionStorage.length")], [true, 0], "it doesn't say so where it began");
    assert.equal(await t.text("#change-google"), "Disconnect Google");
    await t.shot("google-connected");
    await mailbox.next("hal@gmail.com", "was changed");
    await phone.click("#google");
    await phone.ready();
    assert.equal(await phone.text("#me"), "hal");
    await t.type("#google-password", PASSWORD);
    await t.click("#change-google");
    await t.error("google-done", "Google is disconnected");
    await phone.until("the door", "!document.getElementById('door').hidden");
    await t.ready();
    await phone.close(); await t.close();
  }],
  ["someone without a password deletes their account by going to Google once more and opening a link", async () => {
    const t = await Tab.open(await profile(), { width: 390, height: 760 }), gus = { sub: "4004", email: "gus@gmail.com" };
    t.person = gus;
    await t.click("#google");
    await t.error("hint", "Google says you are gus@gmail.com");
    await t.type("#username", "gus");
    await t.click("#enter");
    await t.saveKey();
    await t.ready();
    const open = async () => { await t.menu("settings-open"); await t.until("the ways in", "!document.getElementById('no-password').hidden"); await t.part("delete"); };
    await open();
    t.person = { sub: "4005", email: "other@gmail.com" };
    await t.click("#delete-start");
    await t.error("delete-error", "Nothing was deleted");
    assert.ok(await t.visible("#delete-error"), "it doesn't say so where it began");
    t.person = gus;
    await t.click("#delete-start");
    await t.until("the last question", "document.getElementById('delete-proved').checkVisibility()");
    assert.ok(!(await t.visible("#delete-password")));
    await t.shot("google-delete");
    assert.equal(await t.text("#delete-now"), "Send me the link");
    await t.click("#delete-now");
    await t.error("delete-done", "We sent a link to gus@gmail.com");
    assert.ok(await t.visible("#delete-start") && !(await t.visible("#delete")));
    await t.shot("google-delete-sent");
    const token = await link("gus@gmail.com", "Delete your", "delete");
    await t.click("#settings-close");
    await t.eval(`location.hash = "delete=${token}"`);
    await t.until("the question", `${dialog}.open`);
    assert.equal(await t.eval("location.hash"), "", "the token stayed in the address");
    await t.shot("google-delete-link");
    // Closing it changes nothing.
    await t.click("#link-close");
    assert.equal(await t.eval("fetch('/me').then((r) => r.status)"), 200);
    await t.eval(`location.hash = "delete=${token}"`);
    await t.until("the question", `${dialog}.open`);
    await t.click("#link-go");
    await t.error("account-done", "Your account is deleted.");
    assert.ok(!(await t.eval(`${dialog}.open`)));
    assert.equal(await t.accountKey("gus"), null);
    assert.equal(await t.eval("fetch('/me').then((r) => r.status)"), 401);
    assert.match((await mailbox.next("gus@gmail.com", "was deleted")).text, /can't be undone/);
    await t.close();
  }],
  ["someone from Google whose address isn’t Google’s gets our link, and can correct the address without a password", async () => {
    const t = await Tab.open(await profile());
    t.person = { sub: "3003", email: "ivy@example.org" };
    await t.click("#google");
    await t.until("the form", "document.getElementById('email').checkVisibility() && document.getElementById('email').value === 'ivy@example.org'");
    await t.eval("document.getElementById('email').value = ''");
    await t.type("#email", "ivvy@example.org");
    await t.type("#username", "ivy");
    await t.click("#enter");
    await t.saveKey();
    await t.error("inbox-text", "an email to ivvy@example.org");
    await t.click("#inbox-other");
    assert.ok(!(await t.visible("#inbox-password")));
    await t.type("#inbox-email", "ivy@example.org");
    await t.click("#inbox-send");
    await t.error("inbox-text", "an email to ivy@example.org");
    await t.eval(`location.hash = "confirm=${await link("ivy@example.org", "Confirm", "confirm")}"`);
    await t.until("the question", `${dialog}.open`);
    await t.click("#link-go");
    await t.ready();
    await t.close();
  }],
  ),
  ["an account from before addresses were needed is asked for one, and loses nothing it was writing", async () => {
    await stopServer("SIGTERM");
    await startServer(false);
    const dee = await Tab.open(await profile());
    assert.ok(!(await dee.visible("#mail-way")) && await dee.text("#username-label") === "Username");
    await dee.signUp("dee");
    await stopServer("SIGTERM");
    await dee.until("the end of the connection", "document.getElementById('status').textContent.startsWith('Not connected')");
    await dee.eval("location.hash = 'ada'");
    await dee.until("the conversation", "document.getElementById('peer').textContent === 'ada'");
    await dee.say("Written in between");
    await dee.type("#body", "Half a thought");
    await startServer();
    await dee.until("the question", "document.getElementById('inbox-title').textContent === 'Add your email address'", 20_000);
    assert.ok(!(await dee.visible("#app")) && !(await dee.visible("#inbox-again")));
    await dee.shot("email-add");
    await dee.type("#inbox-email", "dee@example.org");
    await dee.type("#inbox-password", PASSWORD);
    await dee.click("#inbox-send");
    // The page was loaded when there was no email, and works all the same.
    await dee.error("inbox-text", "an email to dee@example.org");
    await dee.eval(`location.hash = "confirm=${await link("dee@example.org", "Confirm", "confirm")}"`);
    await dee.until("the question", `${dialog}.open`);
    await dee.click("#link-go");
    await dee.until("the answer", "document.getElementById('link-text').textContent === 'It belongs to the account dee now.'");
    await dee.click("#link-close");
    await dee.ready();
    await dee.until("the message", "document.querySelector('#talks .last')?.textContent.includes('Written in between')");
    await dee.eval("location.hash = 'ada'");
    await dee.until("the conversation", "document.getElementById('peer').textContent === 'ada'");
    assert.equal(await dee.eval("document.getElementById('body').value"), "Half a thought");
    await dee.close();
    await ada.ready();
    await ada.until("the message", "[...document.querySelectorAll('#talks .last')].some((e) => e.textContent === 'Written in between')", 35_000);
  }],
  ["whoever logs in with a link in someone else's browser sees nothing they were writing", async () => {
    const confirmed = async (t, name) => {
      await t.signUp(name, PASSWORD, `${name}@example.org`);
      await t.eval(`location.hash = "confirm=${await link(`${name}@example.org`, "Confirm", "confirm")}"`);
      await t.until("the question", `${dialog}.open`);
      await t.click("#link-go");
      await t.until("the answer", "document.getElementById('link-text').textContent.includes('now')");
      await t.click("#link-close");
      await t.ready();
    };
    // The end of a connection can take a while to arrive.
    const t = await Tab.open(await profile(), { before: "window.WebSocket = class extends WebSocket { set onclose(f) { super.onclose = f && ((e) => setTimeout(f, 3000, e)); } }" }), other = await Tab.open(await profile());
    await Promise.all([confirmed(t, "fay"), confirmed(other, "gil")]);
    await t.eval("location.hash = 'ada'");
    await t.until("the conversation", "document.getElementById('peer').textContent === 'ada'");
    await t.type("#body", "Only fay may read this");
    await post("/forgot", { username: "gil" });
    await t.eval(`location.hash = "reset=${await link("gil@example.org", "new password", "reset")}"`);
    await t.until("whose it is", "document.getElementById('link-name').value === 'gil' && document.getElementById('link-new').checkVisibility()");
    await t.type("#link-password", NEW_PASSWORD);
    await t.click("#link-go");
    await t.saveKey();
    await t.until("gil", "document.getElementById('me').textContent === 'gil'");
    assert.ok(!(await t.eval("document.getElementById('body').value")), "gil reads what fay was writing");
    await t.eval("location.hash = ''"); await sleep(100); await t.eval("location.hash = 'ada'"); await sleep(100);
    assert.ok(!(await t.eval("document.getElementById('body').value")), "gil reads what fay was writing");
    await t.close(); await other.close();
  }],
  ["logging out at the inbox leads back to the door", async () => {
    const t = await Tab.open(await profile());
    await t.signUp("eve", PASSWORD, "eve@example.org");
    await t.click("#inbox-logout");
    await t.until("the door", "document.getElementById('account').checkVisibility()");
    assert.equal(await t.text("#enter"), "Log in");
    assert.equal(await t.eval("fetch('/me').then((r) => r.status)"), 401);
    assert.ok(!(await t.eval("document.documentElement.outerHTML")).includes("eve@example.org"));
    await t.close();
  }],
  ["logging out leaves no address in the page", async () => {
    await ada.menu("logout");
    await ada.until("the door", "!document.getElementById('door').hidden");
    assert.ok(!(await ada.eval("document.documentElement.outerHTML + JSON.stringify({ ...localStorage, ...sessionStorage })")).includes("example.org"));
  }],
  ["a server that is closed to new people says so, and lets the others in", async () => {
    await stopServer("SIGTERM");
    await startServer(true, { SIGNUPS: "off" });
    const t = await Tab.open(await profile(), { width: 320, height: 568 }), closed = "Blood chat isn’t open to new people yet.";
    assert.ok((await t.text("#other-way")).includes(closed) && !(await t.visible("#switch")));
    await t.fits("a closed server");
    await t.shot("closed");
    await t.click("#home");
    await t.until("the front page", "document.getElementById('try').checkVisibility()");
    assert.ok((await t.visible("#not-open")) && (await t.text("#not-open")) === closed);
    await t.click("#login-open");
    await t.until("the form", "document.getElementById('google').checkVisibility()");
    await t.still();
    t.person = { sub: "5005", email: "kim@gmail.com" };
    await t.click("#google");
    await t.error("account-error", closed);
    assert.ok(await t.visible("#password"), "asks for a name that nobody can take");
    await t.account("ada", NEW_PASSWORD);
    await t.ready();
    await t.close();
  }],
  ["emails call the buttons of the page as the page does", async () => {
    const page = await ada.eval("[...document.querySelectorAll('button, h2')].map((e) => e.textContent.trim())"), named = new Set(mailbox.mails.flatMap((m) => [...m.text.matchAll(/(?:choose|under)\s+"([^"]+)"/g)].map((n) => n[1])));
    assert.ok(named.size >= 2, [...named].join());
    for (const name of named) assert.ok(page.includes(name), `an email sends people to “${name}”, which the page doesn't have`);
  }],
  ["no password, key or link is in the database, its log or the server's log", async () => {
    const found = await databaseSearch();
    assert.ok(found("ada") && found("ada@example.org") && found("Before the reset"), "looking in the wrong place");
    assert.equal(accountKeys.length, 4);
    for (const p of [PASSWORD, NEW_PASSWORD, SMTP_PASSWORD]) assert.ok(!found(p) && !serverLog.includes(p), "a password");
    for (const name of ["ada", "ada@example.org", "ben", "benjamin@example.org"]) {
      const settings = await (await post("/login/start", { username: name }, { "X-Forwarded-For": "10.8.0.2" })).json();
      assert.ok(found.either(settings.salt), "looking in the wrong place");
      const { secret } = await fromPassword(NEW_PASSWORD, settings);
      assert.ok(!found.either(secret) && !serverLog.includes(secret), "a login secret");
    }
    for (const k of accountKeys) assert.ok(!found.either(k) && !serverLog.includes(k), "an account key");
    for (const k of recoveryKeys) assert.ok(!found(k) && !found(k.replaceAll("-", "")) && !serverLog.includes(k), "a recovery key");
    assert.ok(links.length >= 5);
    for (const l of links) assert.ok(!found.either(l) && !serverLog.includes(l), "a link");
    assert.ok(found(gia.sub) && google.questions.length >= 5, "looking in the wrong place");
    for (const s of [SECRET, ...google.questions.flatMap((q) => [q.code, q.code_verifier])]) assert.ok(!found(s) && !serverLog.includes(s), "a secret of a login with Google");
    for (const what of ["password reset by email, ben, ", "email address confirmed, ada, ", "a browser may log in again by email, ada, ", "email address asked for, ben, ", "account created through google, gia, ", "connected to google, hal, ", "disconnected from another service, hal, "]) assert.ok(serverLog.includes(`security: ${what}`), what);
    // The service is given the login of the settings, and nothing else gets in there.
    for (const m of mailbox.mails) assert.deepEqual(m.login, ["chat@example.com", SMTP_PASSWORD]);
  }],
  ["nothing went wrong unseen here either", nothingUnseen],
];

const checks = { front: frontChecks, account: accountChecks, chat: chatChecks, email: emailChecks }[part];
// ONLY=words plays just the checks whose names hold them, for work on one that needs nothing from those before it.
const only = process.env.ONLY;
if (only) checks.splice(0, Infinity, ...checks.flatMap((next) => (Array.isArray(next[0]) ? next : [next])).filter(([name]) => name.includes(only)));
let failed = null, done = 0;
try {
  await startServer();
  for (const next of checks) await Promise.all((Array.isArray(next[0]) ? next : [next]).map(async ([name, check]) => {
    const from = Date.now();
    try { await check(); }
    catch (e) { e.message = `${name}: ${e.message}`; throw e; }
    done++;
    console.log(`ok    ${name} (${Date.now() - from} ms)`);
  }));
} catch (e) {
  failed = e;
  console.log(`FAIL  ${e.message}\n${e.stack}`);
  let n = 0;
  for (const t of tabs.values()) {
    const said = await t.eval("['account-error', 'account-done', 'password-error', 'password-done', 'key-error', 'email-error', 'google-error', 'sessions-error', 'delete-error', 'recovery-error', 'link-title', 'link-text', 'link-error', 'inbox-title', 'inbox-text', 'inbox-error', 'inbox-done', 'status'].map((id) => document.getElementById(id).textContent).filter(Boolean).join(' / ')").catch(() => null);
    if (said === null) continue; // Closed.
    console.log(`      tab ${++n} said: ${said}`);
    await t.shot(`failed-${n}`).catch(() => {});
  }
} finally {
  if (server?.exitCode === null) await stopServer("SIGTERM");
  mailbox.close();
  chrome.removeAllListeners("exit");
  const closed = new Promise((r) => chrome.once("exit", r));
  await call("Browser.close");
  await closed;
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
console.log(failed ? "stopped at the first failure" : `all ${done} passed`);
process.exit(failed ? 1 : 0);
