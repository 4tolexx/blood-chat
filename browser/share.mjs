// Draws web/share.png, the picture that other sites show beside a link to the page: the front page itself, without
// what can only be used there. Run it again when the front page looks different.
//   blood build && node browser/share.mjs
// Needs Node 22 and Chrome. CHROME names another Chrome.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "blood-chat-share-"));
/** Starts a program, and answers what `wanted` finds in what it says. */
function start(program, args, wanted, env = {}) {
  const child = spawn(program, args, { cwd: root, env: { ...process.env, ...env } });
  process.on("exit", () => child.kill());
  return new Promise((done, fail) => {
    let said = "";
    for (const out of [child.stdout, child.stderr]) out.on("data", (d) => { said += d; const m = wanted.exec(said); if (m) done({ child, found: m[0] }); });
    child.once("error", fail);
    child.once("exit", () => fail(new Error(`${program} stopped: ${said}`)));
  });
}

const server = await start(join(root, "blood_chat"), [], /http:\/\/[\d.:]+/, { PORT: 0, DATABASE: join(work, "chat.db") });
const chrome = await start(process.env.CHROME ?? "google-chrome", ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${join(work, "chrome")}`, "--no-first-run", "--disable-gpu", "about:blank"], /ws:\/\/\S+/);
let close = () => chrome.child.kill();
try {
  const cdp = new WebSocket(chrome.found);
  await new Promise((r) => (cdp.onopen = r));
  const waiting = new Map();
  cdp.onmessage = ({ data }) => { const m = JSON.parse(data); waiting.get(m.id)?.(m); };
  let calls = 0, sessionId;
  const call = async (method, params = {}) => {
    const { result, error } = await new Promise((done) => { waiting.set(++calls, done); cdp.send(JSON.stringify({ id: calls, method, params, sessionId })); });
    if (error || result.exceptionDetails) throw new Error(error?.message ?? result.exceptionDetails.exception.description);
    return result;
  };
  // Asked to, Chrome ends its other processes too, which still write to its folder.
  close = () => { sessionId = undefined; call("Browser.close").catch(() => {}); };
  const { targetId } = await call("Target.createTarget", { url: "about:blank" });
  sessionId = (await call("Target.attachToTarget", { targetId, flatten: true })).sessionId;
  await call("Emulation.setDeviceMetricsOverride", { width: 1200, height: 630, deviceScaleFactor: 1, mobile: false });
  await call("Emulation.setScrollbarsHidden", { hidden: true });
  await call("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  await call("Page.navigate", { url: server.found });
  await call("Runtime.evaluate", { awaitPromise: true, expression: `(async () => {
    const until = async (ready) => { for (const stop = Date.now() + 10_000; !ready();) { if (Date.now() > stop) throw new Error("the front page didn't get ready"); await new Promise((r) => setTimeout(r, 50)); } };
    await until(() => document.querySelectorAll("#talk0 .in:not(.writing)").length === 1);
    for (const id of ["login-open", "lead", "demo"]) document.getElementById(id).style.display = "none";
    document.getElementById("box").style.marginTop = "1.6rem";
    await until(() => document.getAnimations().length === 0);
  })()` });
  const { data } = await call("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(root, "web/share.png"), Buffer.from(data, "base64"));
} finally {
  const gone = Promise.all([server, chrome].map(({ child }) => new Promise((r) => child.once("exit", r))));
  server.child.kill();
  close();
  await gone;
  rmSync(work, { recursive: true, force: true, maxRetries: 5 });
}
process.exit();
