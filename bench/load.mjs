// Measures a running server. Needs Node 22 and no packages.
//   node bench/load.mjs ws://127.0.0.1:3000/ws [idle] [busy] [seconds] [server's process id]
// Opens `idle` connections that do nothing, then lets `busy` ones each send 100 bytes, wait for the
// ack and send again. Every message is also delivered to one connection of its recipient.
// It creates an account for every 20 idle and every 10 busy connections, so use a throwaway DATABASE.
//   node bench/load.mjs ws://127.0.0.1:3000/ws groups [people] [seconds] [server's process id]
// The same with `people` in groups of 50, each with an account and one connection. Every message goes to
// the other 49, and one person in ten says after each batch how far they have read, as the page does.
// Someone else logs in again and again meanwhile.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { performance } from "node:perf_hooks";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const GROUP = 50;
const hex = (n) => randomBytes(n).toString("hex");
const range = (n) => Array.from({ length: n }, (_, i) => i);
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
const sorted = (list) => list.sort((a, b) => a - b);
const at = (list, share) => list[Math.floor((list.length - 1) * share)]?.toFixed(1);
const processor = (pid) => {
  // The name in the second field can hold spaces. The clock ticks 100 times a second.
  const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ");
  return (Number(f[11]) + Number(f[12])) / 100;
};
const memory = (pid) => (pid ? Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`))[1]) : 0);

let line, base;
async function post(path, body) {
  const r = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.${[...randomBytes(3)].join(".")}` }, body: JSON.stringify(body) });
  await r.arrayBuffer();
  return r;
}
async function account() {
  const username = `b_${hex(8)}`, secret = hex(32);
  for (;;) {
    // The server can't tell that these keys are made up.
    const r = await post("/register", { username, password: { salt: hex(16), memory_kib: 65536, passes: 3, secret, sealed_key: hex(60) }, recovery: { secret: hex(32), sealed_key: hex(60) } });
    if (r.status === 201) return { username, secret, cookie: r.headers.get("set-cookie").split(";")[0] };
    if (r.status !== 429) throw new Error(`register: ${r.status}`);
    await wait(200);
  }
}
const connect = (cookie) => new Promise((ok, no) => {
  const ws = new WebSocket(line, { headers: { cookie } });
  ws.onopen = () => ok(ws);
  ws.onerror = () => no(new Error("a connection failed"));
});
async function inTurns(items, size, work) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(work)));
  return out;
}

if (!isMainThread) await members();
else {
  const args = process.argv.slice(2), address = args.shift() ?? "ws://127.0.0.1:3000/ws";
  line = `${address}?protocol=2`;
  base = address.replace(/^ws/, "http").replace(/\/ws$/, "");
  process.exit(await (args[0] === "groups" ? groups(...args.slice(1).map(Number)) : pairs(...args.map(Number))));
}

async function pairs(idle = 1000, busy = 100, seconds = 5, pid) {
  const run = hex(4);
  const people = await inTurns(range(Math.ceil(idle / 20) + Math.ceil(busy / 20) * 2), 10, account);
  const senders = people.splice(0, Math.ceil(busy / 20) * 2);
  const before = memory(pid);
  let lost = 0;
  await inTurns(range(idle), 200, async (i) => { (await connect(people[Math.trunc(i / 20)].cookie)).onclose = () => lost++; });
  console.log(`${idle} idle connections${pid ? `: ${((memory(pid) - before) / Math.max(idle, 1)).toFixed(2)} KiB each, ${Math.round(memory(pid) / 1024)} MiB in all` : ""}`);

  let delivered = 0, wrong = 0;
  await Promise.all(senders.map(async ({ username, cookie }) => {
    const ws = await connect(cookie);
    await new Promise((ok) => {
      ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.type === "sync_done") ok(); if (m.type === "event" && m.event.by !== username) delivered++; };
      ws.send(JSON.stringify({ type: "sync", after: 0 }));
    });
  }));
  // Someone who never got an answer may send only a few, so each writes to their partner first.
  const conversations = await Promise.all(senders.map(async ({ cookie }, i) => {
    const ws = await connect(cookie);
    const conversation = await new Promise((ok) => {
      ws.onmessage = ({ data }) => ok(JSON.parse(data).conversation);
      ws.send(JSON.stringify({ type: "send", client_id: `${run}:first`, to: senders[i ^ 1].username, body: "hello" }));
    });
    ws.close();
    return conversation;
  }));
  delivered = 0;
  const waits = [];
  let on = true;
  const talkers = await Promise.all(range(busy).map(async (i) => {
    const me = i % senders.length, conversation = conversations[me], ws = await connect(senders[me].cookie);
    let n = 0, since;
    const next = () => { since = performance.now(); ws.send(JSON.stringify({ type: "send", client_id: `${run}-${i}-${n++}`, conversation, body: "x".repeat(100) })); };
    ws.onmessage = ({ data }) => { if (!on) return; if (JSON.parse(data).type !== "ack") wrong++; waits.push(performance.now() - since); next(); };
    return next;
  }));
  const start = performance.now();
  for (const next of talkers) next();
  await wait(seconds * 1000);
  on = false;
  const took = (performance.now() - start) / 1000;
  sorted(waits);
  console.log(`${busy} busy connections: ${Math.round(waits.length / took)} messages per second, ack p50 ${at(waits, 0.5)} ms, p99 ${at(waits, 0.99)} ms, longest ${at(waits, 1)} ms`);
  await wait(500);
  console.log(`${delivered} of ${waits.length} acked messages were delivered, ${wrong} answers were errors, ${lost} idle connections were lost`);
  return wrong || lost || delivered < waits.length ? 1 : 0;
}

async function groups(people = 1000, seconds = 5, pid) {
  const accounts = await inTurns(range(Math.ceil(people / GROUP) * GROUP + 200), 20, account);
  const strangers = accounts.splice(-200);
  // Whole groups go to one thread, and there is one thread for the server's hub and one for its logins.
  const count = Math.min(accounts.length / GROUP, Math.max(1, availableParallelism() - 3));
  const workers = range(count).map((w) => new Worker(new URL(import.meta.url), {
    workerData: { line, base, groups: range(accounts.length / GROUP).filter((g) => g % count === w).map((g) => accounts.slice(g * GROUP, (g + 1) * GROUP)) },
  }));
  const say = (what) => { for (const w of workers) w.postMessage(what); };
  const hear = () => Promise.all(workers.map((w) => new Promise((ok, no) => { w.once("message", ok); w.once("error", no); })));
  await hear();
  console.log(`${accounts.length} people in ${accounts.length / GROUP} groups, on ${count} threads${pid ? `, server ${Math.round(memory(pid) / 1024)} MiB` : ""}`);

  const logins = [];
  let on = true, refused = 0;
  const used = pid && processor(pid), start = performance.now();
  say("start");
  const visitor = (async () => {
    for (let i = 0; on; i++) {
      const since = performance.now(), { username, secret } = strangers[i % strangers.length];
      if ((await post("/login", { username, secret })).status !== 200) refused++;
      logins.push(performance.now() - since);
      await wait(20);
    }
  })();
  await wait(seconds * 1000);
  on = false;
  const took = (performance.now() - start) / 1000, busy = pid && (processor(pid) - used) / took;
  say("stop");
  const parts = await hear();
  await visitor;
  const sum = (key) => parts.reduce((all, p) => all + p[key], 0), waits = sorted(parts.flatMap((p) => [...p.waits]));
  sorted(logins);
  const frames = sum("inTime"), events = sum("eventsInTime");
  console.log(`${Math.round(sum("ackedInTime") / took)} messages per second, ack p50 ${at(waits, 0.5)} ms, p99 ${at(waits, 0.99)} ms, longest ${at(waits, 1)} ms`);
  console.log(`${Math.round(frames / took)} frames per second reached the clients: ${Math.round(events / took)} messages, ${Math.round(sum("readsInTime") / took)} read positions, for ${Math.round(sum("reportsInTime") / took)} that were sent`);
  console.log(`${logins.length} logins meanwhile: p50 ${at(logins, 0.5)} ms, p99 ${at(logins, 0.99)} ms, longest ${at(logins, 1)} ms, ${refused} refused`);
  console.log(`The busiest client thread worked ${Math.round(Math.max(...parts.map((p) => p.load)) * 100)} % of the time${pid ? `, the server used ${busy.toFixed(2)} cores and ${Math.round(memory(pid) / 1024)} MiB` : ""}`);
  const wanted = sum("acked") * (GROUP - 1);
  console.log(`${sum("events")} of ${wanted} deliveries arrived, ${sum("gaps")} out of order, ${sum("wrong")} answers were errors, ${sum("unanswered")} messages got no ack, ${sum("lost")} connections were lost`);
  return sum("events") !== wanted || sum("gaps") || sum("wrong") || sum("unanswered") || sum("lost") || refused ? 1 : 0;
}

/** One thread's groups. */
async function members() {
  ({ line, base } = workerData);
  const run = hex(4), c = { acked: 0, events: 0, reads: 0, reports: 0, gaps: 0, wrong: 0, lost: 0, unanswered: 0 }, waits = [];
  let on = false, over = false;
  const everyone = [];
  for (const people of workerData.groups) {
    const lines = await Promise.all(people.map(async ({ username, cookie }, i) => {
      const me = { username, i, ws: await connect(cookie), seen: 0, waiting: false };
      me.ask = (what, until) => new Promise((ok) => {
        me.ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (until(m)) ok(m); };
        me.ws.send(JSON.stringify(what));
      });
      await me.ask({ type: "sync", after: 0 }, (m) => m.type === "sync_done");
      return me;
    }));
    const [admin, ...others] = lines;
    const { conversation } = await admin.ask({ type: "create", client_id: `${run}:create`, name: "Busy" }, (m) => m.type === "ack");
    // They have never written to each other, so each is asked and says yes.
    for (const o of others) {
      await admin.ask({ type: "add", client_id: `${run}:${o.i}`, conversation, user: o.username }, (m) => m.type === "ack");
      await o.ask({ type: "answer", conversation, accept: true }, (m) => m.type === "event" && m.event.kind === "joined");
    }
    for (const me of lines) Object.assign(me, { conversation });
    everyone.push(...lines);
  }
  // Whoever came first is still being told of those who came last.
  await wait(500);
  const text = "x".repeat(100);
  for (const me of everyone) {
    const { ws, conversation } = me, reads = me.i % 10 === 0;
    let k = 0, since = 0, soon = false;
    const report = () => { soon = false; if (over) return; c.reports++; ws.send(`{"type":"read","conversation":${conversation},"up_to":${me.seen}}`); };
    const next = (n) => {
      // By the numbers, each has everything.
      if (me.seen && n !== me.seen + 1) c.gaps++;
      me.seen = n;
      if (reads && !soon && !over) { soon = true; setTimeout(report); }
    };
    me.send = () => { me.waiting = true; since = performance.now(); ws.send(`{"type":"send","client_id":"${run}-${me.i}-${k++}","conversation":${conversation},"body":"${text}"}`); };
    ws.onmessage = ({ data }) => {
      const m = JSON.parse(data);
      if (m.type === "event") { c.events++; next(m.event.n); }
      else if (m.type === "read") c.reads++;
      else if (m.type === "ack") { c.acked++; if (on) waits.push(performance.now() - since); me.waiting = false; next(m.n); if (on) me.send(); }
      else c.wrong++;
    };
    ws.onclose = () => { c.lost++; };
  }
  parentPort.postMessage("ready");
  await new Promise((ok) => parentPort.once("message", ok));
  const from = performance.eventLoopUtilization();
  on = true;
  for (const me of everyone) me.send();
  await new Promise((ok) => parentPort.once("message", ok));
  on = false;
  const { utilization } = performance.eventLoopUtilization(from), then = { ...c };
  // What is still on its way counts for whether anything is missing, and not for the speed.
  for (let last = -1, quiet = 0, i = 0; i < 300 && quiet < 5; i++) {
    const now = c.events + c.acked;
    quiet = now === last && !everyone.some((me) => me.waiting) ? quiet + 1 : 0;
    last = now;
    await wait(100);
  }
  over = true;
  c.unanswered = everyone.filter((me) => me.waiting).length;
  parentPort.postMessage({ ...c, waits, load: utilization, ackedInTime: then.acked, eventsInTime: then.events, readsInTime: then.reads, reportsInTime: then.reports, inTime: then.acked + then.events + then.reads });
}
