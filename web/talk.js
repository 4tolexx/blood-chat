// The list of conversations and the one that is open: draws what `Chat` knows, and passes on what the person writes.
// Text from people only ever goes in through `textContent`.
import { isPerson } from "/account.js";
import { clock, dayOf, el, longDay, shortTime } from "/look.js";
import { problem } from "/words.js";

const $ = (id) => document.getElementById(id);
const MAX_BODY = 4096;
const SHOWN = 200;
/** Messages closer together than this, from one person, are drawn as one run. */
const RUN_MS = 5 * 60_000;

let chat = null;
let open = null;
let shown = SHOWN;
/** Something to tell the person for a few seconds. */
let notice = "";
const drafts = new Map();
/** Names that the server says someone has. */
const found = new Set();

/** Shows the conversations of this chat, and the one in the address. */
export function begin(next) {
  chat = next;
  openFromAddress();
}

/** Stops showing them, but keeps what was being written: the same person will go on. */
export function pause() { chat = open = null; }

/** Leaves nothing of them in the page. */
export function end() {
  pause();
  notice = "";
  drafts.clear();
  found.clear();
  $("find").reset();
  $("find-error").textContent = "";
  $("messages").replaceChildren();
  $("talks").replaceChildren();
  $("body").value = "";
  document.title = "Blood chat";
}

/** The name in the address while a conversation is open, or null. */
export const current = () => open;

let noticeEnds;
export function notify(text, ms = 6000) {
  notice = text;
  drawSoon();
  clearTimeout(noticeEnds);
  noticeEnds = setTimeout(() => { notice = ""; drawSoon(); }, ms);
}

// Choosing a conversation. The address holds the name, so Back and Reload work.

/** What the server calls whoever deleted their account. No username has a hyphen. */
const isGone = (name) => /^deleted-[0-9]+$/.test(name);
const nameFor = (name) => (isGone(name) ? "Deleted account" : name);

const nobody = (name) => `Nobody here is called ${name}.`;

/** Whether someone has this name. The server is asked only about people we have no conversation with. */
async function exists(name) {
  if (found.has(name) || chat.talks.get(name)?.length) return true;
  const there = await isPerson(name);
  if (there) found.add(name);
  return there;
}

export function openFromAddress() {
  if (!chat) return;
  $("find-error").textContent = "";
  if (open) drafts.set(open, $("body").value);
  const name = location.hash.slice(1);
  open = /^[a-z0-9_]{3,32}$/.test(name) || isGone(name) ? name : null;
  shown = SHOWN;
  $("app").classList.toggle("in-talk", open !== null);
  $("peer").textContent = nameFor(open ?? "");
  $("composer").hidden = !open || isGone(open);
  $("gone").hidden = !open || !isGone(open);
  $("messages").replaceChildren();
  $("body").value = drafts.get(open) ?? "";
  fitComposer();
  draw();
  $("scroll").scrollTop = $("scroll").scrollHeight;
  if (open && !isGone(open) && matchMedia("(pointer: fine)").matches) $("body").focus();
  if (open && !isGone(open)) leaveIfNobody(open);
}

/** The address can hold any name. The conversation opens at once, because it nearly always is a real one, as
    after a reload, and closes again if nobody has the name. */
async function leaveIfNobody(name) {
  const here = chat;
  // Without an answer it stays open: the server still refuses a message to nobody.
  const there = await exists(name).catch(() => true);
  if (there || chat !== here || open !== name) return;
  drafts.delete(name);
  $("body").value = "";
  history.replaceState(null, "", location.pathname);
  openFromAddress();
  $("find-error").textContent = nobody(name);
}

let finding = false;
$("find").onsubmit = async (e) => {
  e.preventDefault();
  if (finding) return;
  const here = chat;
  const name = $("find-name").value.trim().toLowerCase();
  const good = /^[a-z0-9_]{3,32}$/.test(name);
  $("find-error").textContent = good ? "" : "A username is 3 to 32 letters, digits or underscores.";
  if (!good) return;
  finding = true;
  let wrong = "";
  try { if (!(await exists(name))) wrong = nobody(name); } catch (err) { wrong = problem(err); } finally { finding = false; }
  if (chat !== here) return;
  $("find-error").textContent = wrong;
  if (wrong) return;
  $("find-name").value = "";
  location.hash = name;
};
$("find-name").oninput = () => { $("find-error").textContent = ""; };

// Writing.

$("composer").onsubmit = (e) => {
  e.preventDefault();
  const body = $("body").value.trim();
  if (!body || tooLong() > 0) return;
  $("body").value = "";
  fitComposer();
  chat.send(open, body);
  $("scroll").scrollTop = $("scroll").scrollHeight;
  $("body").focus();
};

$("body").onkeydown = (e) => {
  // On a touch keyboard Enter is the only way to start a new line.
  if (e.key !== "Enter" || e.shiftKey || e.isComposing || matchMedia("(pointer: coarse)").matches) return;
  e.preventDefault();
  $("composer").requestSubmit();
};

$("body").oninput = () => {
  fitComposer();
  if ($("body").value.trim()) chat.writing(open);
};

function tooLong() { return new TextEncoder().encode($("body").value.trim()).length - MAX_BODY; }

function fitComposer() {
  const box = $("body");
  box.style.height = "auto";
  box.style.height = `${box.scrollHeight + box.offsetHeight - box.clientHeight}px`;
  $("too-long").textContent = tooLong() > 0 ? "This is too long to send as one message. Split it up." : "";
}

// Drawing.

let drawing = false;
export function drawSoon() {
  if (drawing) return;
  drawing = true;
  // A timer rather than an animation frame, which a hidden tab would never get.
  setTimeout(() => { drawing = false; if (chat) draw(); });
}

function draw() {
  if (open && document.visibilityState === "visible" && chat.live) chat.markRead(open);
  $("status").textContent = chat.connected ? (chat.live ? notice : "Getting your messages…") : chat.failures ? "Not connected. Trying again…" : "Connecting…";
  drawTalks();
  drawMessages();
}

function drawTalks() {
  const when = (peer) => chat.talks.get(peer).at(-1)?.at ?? 0;
  const peers = [...chat.talks.keys()].filter((p) => chat.talks.get(p).length).sort((a, b) => when(b) - when(a));
  let unread = 0;
  const focused = document.activeElement?.closest("#talks a")?.hash;
  $("talks").replaceChildren(...peers.map((peer) => {
    const last = chat.talks.get(peer).at(-1);
    const n = chat.unread(peer);
    unread += n;
    const name = el("strong", {}, nameFor(peer));
    if (chat.online.get(peer)) name.append(el("span", { className: "online" }, el("span", { className: "sr" }, " (online)")));
    const link = el("a", { href: `#${peer}` },
      name,
      el("time", {}, shortTime(last.at)),
      el("span", { className: "last" }, chat.typing.has(peer) ? "Writing…" : (last.mine ? "You: " : "") + last.body));
    if (n) link.append(el("span", { className: "count", ariaLabel: `${n} unread` }, String(n)));
    if (peer === open) link.setAttribute("aria-current", "page");
    return el("li", {}, link);
  }));
  if (focused) $("talks").querySelector(`a[href="${focused}"]`)?.focus();
  $("no-talks").hidden = peers.length > 0 || !chat.live;
  document.title = unread ? `(${unread}) Blood chat` : "Blood chat";
}

function drawMessages() {
  if (!open) return;
  $("peer-status").textContent = chat.typing.has(open) ? "Writing…" : chat.online.has(open) ? (chat.online.get(open) ? "Online" : "Offline") : "";
  const all = chat.talks.get(open) ?? [];
  const list = all.slice(-shown);
  const scroll = $("scroll");
  const atEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60;
  $("earlier").hidden = all.length <= shown;
  $("empty").hidden = all.length > 0 || !chat.live;
  $("empty").textContent = isGone(open) ? "Nothing here." : `Nothing here yet. Write the first message to ${open}.`;

  // Elements stay with their message, so an outline can fill in and a screen reader hears only news.
  const read = all.findLast((m) => m.mine && m.id <= (chat.readByPeer.get(open) ?? 0));
  const wanted = new Set(list.map((m) => (m.el ??= bubble(m))));
  for (const old of [...$("messages").children]) if (!wanted.has(old)) old.remove();
  list.forEach((m, i) => {
    const before = list[i - 1], after = list[i + 1];
    const starts = !sameRun(before, m), ends = !sameRun(m, after);
    const newDay = !before || dayOf(before.at) !== dayOf(m.at);
    m.el.className = [m.mine ? "out" : "in", !m.id && !m.failed && "waiting", m.failed && "failed", starts && "starts", ends && "ends"].filter(Boolean).join(" ");
    m.el.querySelector(".day").textContent = newDay ? longDay(m.at) : "";
    m.el.querySelector(".sr").textContent = starts ? (m.mine ? "You: " : `${nameFor(open)}: `) : "";
    m.el.querySelector(".note").textContent = note(m, ends, m === read);
    if ($("messages").children[i] !== m.el) $("messages").insertBefore(m.el, $("messages").children[i] ?? null);
  });
  if (atEnd) scroll.scrollTop = scroll.scrollHeight;
}

function bubble(m) {
  return el("li", {},
    el("div", { className: "day" }),
    el("p", {}, el("span", { className: "sr" }), el("span", { className: "body", dir: "auto" }, m.body)),
    el("div", { className: "note" }));
}

function note(m, ends, read) {
  if (m.failed === "no_such_user") return `Not sent. Nobody here is called ${m.to}.`;
  if (m.failed === "no_reply_yet") return `Not sent. You can write more once ${m.to} has answered.`;
  if (m.failed === "server_full") return "Not sent. This server has no room for more messages.";
  if (m.failed === "storage_full") return "Not sent. You have used all your space on this server.";
  if (m.failed) return "Not sent. The server refused this message.";
  if (!m.id) return ends ? "Sending…" : "";
  if (read) return `${clock.format(m.at)} · Read`;
  return ends ? clock.format(m.at) : "";
}

function sameRun(a, b) {
  return a && b && a.mine === b.mine && !a.failed && !b.failed && b.at - a.at < RUN_MS && dayOf(a.at) === dayOf(b.at);
}

$("earlier").onclick = () => {
  const scroll = $("scroll");
  const fromEnd = scroll.scrollHeight - scroll.scrollTop;
  shown += SHOWN;
  drawMessages();
  scroll.scrollTop = scroll.scrollHeight - fromEnd;
};

document.addEventListener("visibilitychange", () => {
  if (!chat || document.visibilityState !== "visible") return;
  chat.wake();
  draw();
});
addEventListener("online", () => chat?.wake());
