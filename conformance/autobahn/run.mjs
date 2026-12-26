// Runs the Autobahn test suite, all of it, against the server's own WebSocket code behind a small echo program.
//   node conformance/autobahn/run.mjs [FOLDER]      FOLDER keeps the full reports
// Needs Blood, Node 22 and Docker with the image crossbario/autobahn-testsuite, on Linux.
// It runs twice: with the server's limits as they are, and with room for the suite's largest messages.
import { execFile, spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = join(import.meta.dirname, "../..");
const work = mkdtempSync(join(tmpdir(), "blood-chat-autobahn-"));
const keep = process.argv[2];
const IMAGE = "crossbario/autobahn-testsuite";
// Side by side, and the ones about speed by themselves.
const GROUPS = [["1.*", "2.*", "3.*", "4.*", "5.*", "7.*", "10.*"], ["6.*"], ["9.*"], ["12.*"], ["13.*"]];

const children = [];
async function build(name, change) {
  const dir = join(work, name);
  mkdirSync(join(dir, "src"), { recursive: true });
  cpSync(join(import.meta.dirname, "package.blood"), join(dir, "package.blood"));
  cpSync(join(import.meta.dirname, "echo.blood"), join(dir, "src/main.blood"));
  for (const file of ["ws_conn.blood", "hub_loop.blood"]) writeFileSync(join(dir, "src", file), change(readFileSync(join(root, "src", file), "utf8")));
  await run("blood", ["pkg", "lock", "--offline"], { cwd: dir });
  await run("blood", ["build", "-o", "./echo"], { cwd: dir });
  return join(dir, "echo");
}

async function suite(name, program) {
  const results = {};
  await Promise.all(GROUPS.map(async (cases, i) => {
    const echo = spawn(program, { stdio: ["ignore", "pipe", "inherit"] });
    children.push(echo);
    const port = await new Promise((done, fail) => { echo.stdout.once("data", (d) => done(/:(\d+)\s/.exec(d)[1])); echo.once("exit", () => fail(new Error("the echo program stopped"))); });
    const out = join(work, `${name}-${i}`);
    mkdirSync(out);
    writeFileSync(join(out, "spec.json"), JSON.stringify({ outdir: "/reports", servers: [{ agent: name, url: `ws://127.0.0.1:${port}` }], cases, "exclude-cases": [], "exclude-agent-cases": {} }));
    const from = Date.now();
    await run("docker", ["run", "--rm", "--network", "host", "--user", `${process.getuid()}:${process.getgid()}`, "-v", `${out}:/reports`, IMAGE, "wstest", "-m", "fuzzingclient", "-s", "/reports/spec.json"], { maxBuffer: 1 << 28 });
    console.log(`      ${name}, ${cases.join(" ")}: ${((Date.now() - from) / 1000).toFixed(0)} s`);
    Object.assign(results, JSON.parse(readFileSync(join(out, "index.json")))[name]);
    if (echo.exitCode !== null) throw new Error(`the echo program ended during ${cases}`);
    echo.kill("SIGTERM");
  }));
  return results;
}

// What we expect of each case, and why, or nothing when it is a fault.
const CASES = 517;
const BINARY = /^(1\.2|9\.2|9\.4|9\.6|9\.8)\./;
// 3.4, 4.1.5 and 4.2.5 send the same byte by byte. They only count as late when this computer is so busy that
// the server gets the message and the broken frame at once.
const LATE = new Set(["3.2", "3.3", "3.4", "4.1.3", "4.1.4", "4.1.5", "4.2.3", "4.2.4", "4.2.5", "5.15"]);
function expected(id, r, withRoom) {
  if (r.behaviorClose !== "OK" && r.behaviorClose !== "INFORMATIONAL" && r.behavior !== "FAILED") return;
  switch (r.behavior) {
    case "OK": return "passed";
    case "INFORMATIONAL": return "passed: the standard leaves this open";
    case "UNIMPLEMENTED": return /^1[23]\./.test(id) ? "skipped: we offer no compression" : undefined;
    case "NON-STRICT":
      if (LATE.has(id)) return "allowed: a broken frame ends the connection before the message ahead of it is answered";
      return /^6\.4\.[1-4]$/.test(id) ? "allowed: text is checked when the message is complete, not in each piece" : undefined;
    case "FAILED":
      if (BINARY.test(id) && r.remoteCloseCode === 1003) return "refused on purpose: binary messages, with code 1003";
      // It has to be the size and nothing else, so with room for it the same case has to pass.
      return r.remoteCloseCode === 1009 && (BINARY.test(id) || withRoom?.behavior === "OK") ? "refused on purpose: larger than 16 KB, with code 1009" : undefined;
  }
}

const byNumber = (a, b) => a.localeCompare(b, "en", { numeric: true });
let failed;
try {
  const began = Date.now();
  const raise = (s) => s.replace("MAX_MESSAGE: u64 = 16_384", "MAX_MESSAGE: u64 = 33_554_432").replace("MAX_OUTGOING: u64 = 262_144", "MAX_OUTGOING: u64 = 67_108_864");
  const programs = await Promise.all([build("limits-as-they-are", (s) => s), build("limits-raised", raise)]);
  console.log(`built in ${((Date.now() - began) / 1000).toFixed(0)} s`);
  const names = ["limits-as-they-are", "limits-raised"];
  const all = await Promise.all(names.map((n, i) => suite(n, programs[i])));
  const [real, raised] = all;
  for (const [i, results] of all.entries()) {
    const counts = {}, wrong = [];
    for (const [id, r] of Object.entries(results).sort(([a], [b]) => byNumber(a, b))) {
      const as = expected(id, r, i === 0 ? raised[id] : undefined);
      counts[as ?? "WRONG"] = (counts[as ?? "WRONG"] ?? 0) + 1;
      if (!as) wrong.push(`${id}: ${r.behavior}, close ${r.behaviorClose}, code ${r.remoteCloseCode}`);
    }
    console.log(`== ${names[i]}: ${Object.keys(results).length} cases`);
    for (const [how, n] of Object.entries(counts)) console.log(`${String(n).padStart(6)}  ${how}`);
    for (const w of wrong) console.log(`FAIL  ${w}`);
    if (wrong.length || Object.keys(results).length !== CASES) failed ??= new Error("not what we expect");
  }
  console.log(`${((Date.now() - began) / 1000).toFixed(0)} s in all`);
} catch (e) { failed = e; }
for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
if (keep) { mkdirSync(keep, { recursive: true }); cpSync(work, keep, { recursive: true, filter: (f) => !/\/(src|\.blood|echo)$/.test(f) }); }
rmSync(work, { recursive: true });
if (failed) { console.error(failed); process.exit(1); }
