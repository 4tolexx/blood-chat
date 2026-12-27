// Measures a running server. Needs Node 22 and no packages.
//   node bench/load.mjs ws://127.0.0.1:3000/ws [idle] [busy] [seconds] [server's process id]
// Opens `idle` connections that do nothing, then lets `busy` ones each send 100 bytes, wait for the
// ack and send again. Every message is also delivered to one connection of its recipient.
// It creates an account for every 20 idle and every 10 busy connections, so use a throwaway DATABASE.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

const [address = "ws://127.0.0.1:3000/ws", idle = 1000, busy = 100, seconds = 5, pid] = process.argv.slice(2).map((a, i) => (i ? Number(a) : a));
const base = address.replace(/^ws/, "http").replace(/\/ws$/, "");
const hex = (n) => randomBytes(n).toString("hex");
const line = `${address}?protocol=2`;
const run = hex(4);

async function account() {
  const username = `b_${randomBytes(8).toString("hex")}`;
  for (;;) {
    const r = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": `10.${[...randomBytes(3)].join(".")}` },
      // The server can't tell that these keys are made up.
      body: JSON.stringify({ username, password: { salt: hex(16), memory_kib: 65536, passes: 3, secret: hex(32), sealed_key: hex(60) }, recovery: { secret: hex(32), sealed_key: hex(60) } }),
    });
    if (r.status === 201) return { username, cookie: r.headers.get("set-cookie").split(";")[0] };
    if (r.status !== 429) throw new Error(`register: ${r.status}`);
    await new Promise((ok) => setTimeout(ok, 200));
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
const range = (n) => Array.from({ length: n }, (_, i) => i);
const memory = () => (pid ? Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`))[1]) : 0);

const people = await inTurns(range(Math.ceil(idle / 20) + Math.ceil(busy / 20) * 2), 10, account);
const senders = people.splice(0, Math.ceil(busy / 20) * 2);
const before = memory();
let lost = 0;
await inTurns(range(idle), 200, async (i) => { (await connect(people[Math.trunc(i / 20)].cookie)).onclose = () => lost++; });
console.log(`${idle} idle connections${pid ? `: ${((memory() - before) / Math.max(idle, 1)).toFixed(2)} KiB each, ${Math.round(memory() / 1024)} MiB in all` : ""}`);

let delivered = 0, wrong = 0;
await Promise.all(senders.map(async ({ username, cookie }) => {
  const ws = await connect(cookie);
  await new Promise((ok) => {
    ws.onmessage = ({ data }) => { const m = JSON.parse(data); if (m.type === "sync_done") ok(); if (m.type === "event" && m.event.by !== username) delivered++; };
    ws.send(JSON.stringify({ type: "sync", after: 0 }));
  });
}));
// Someone who never got an answer may send only a few, so each writes to their partner first.
await Promise.all(senders.map(async ({ cookie }, i) => {
  const ws = await connect(cookie);
  await new Promise((ok) => {
    ws.onmessage = ok;
    ws.send(JSON.stringify({ type: "send", client_id: `${run}:first`, to: senders[i ^ 1].username, body: "hello" }));
  });
  ws.close();
}));
delivered = 0;
const waits = [];
let on = true;
const talkers = await Promise.all(range(busy).map(async (i) => {
  const me = i % senders.length, to = senders[me ^ 1].username, ws = await connect(senders[me].cookie);
  let n = 0, at;
  const next = () => { at = performance.now(); ws.send(JSON.stringify({ type: "send", client_id: `${run}-${i}-${n++}`, to, body: "x".repeat(100) })); };
  ws.onmessage = ({ data }) => { if (!on) return; if (JSON.parse(data).type !== "ack") wrong++; waits.push(performance.now() - at); next(); };
  return next;
}));
const start = performance.now();
for (const next of talkers) next();
await new Promise((ok) => setTimeout(ok, seconds * 1000));
on = false;
const took = (performance.now() - start) / 1000;
waits.sort((a, b) => a - b);
const at = (share) => waits[Math.floor((waits.length - 1) * share)]?.toFixed(1);
console.log(`${busy} busy connections: ${Math.round(waits.length / took)} messages per second, ack p50 ${at(0.5)} ms, p99 ${at(0.99)} ms, longest ${at(1)} ms`);
await new Promise((ok) => setTimeout(ok, 500));
console.log(`${delivered} of ${waits.length} acked messages were delivered, ${wrong} answers were errors, ${lost} idle connections were lost`);
process.exit(wrong || lost || delivered < waits.length ? 1 : 0);
