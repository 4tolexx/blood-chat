// The list of conversations and the one that is open: draws what `Chat` knows, and passes on what the person writes.
// Text from people only ever goes in through `textContent`.
import { isPerson } from "/account.js";
import { arrange, clock, dayOf, el, face, fly, icon, isGone, longDay, move, nameFor, rise, settle, shortTime, slide, vessels } from "/look.js";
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
export function pause() {
  if (open) drafts.set(open, $("body").value);
  chat = open = null;
}

/** Leaves nothing of them in the page. */
export function end() {
  pause();
  notice = "";
  drafts.clear();
  found.clear();
  rows.clear();
  $("find").reset();
  $("find-error").textContent = "";
  for (const id of ["messages", "talks", "write-to", "peer", "peer-face", "peer-status"]) $(id).replaceChildren();
  for (const id of ["write-to", "nobody-like"]) $(id).hidden = true;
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

const isName = (text) => /^[a-z0-9_]{3,32}$/.test(text);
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
  open = isName(name) || isGone(name) ? name : null;
  shown = SHOWN;
  $("app").classList.toggle("in-talk", open !== null);
  $("peer").textContent = nameFor(open ?? "");
  $("composer").hidden = !open || isGone(open);
  $("gone").hidden = !open || !isGone(open);
  $("messages").replaceChildren();
  $("body").value = drafts.get(open) ?? "";
  fitComposer();
  drawn = null;
  draw();
  toEnd();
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

/** Without capitals, dots and accents, which no username has. */
const plain = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").trim().toLowerCase();
let finding = false;
/** The name in the field, once the server has said that nobody has it. */
let missing = "";
$("find").onsubmit = async (e) => {
  e.preventDefault();
  if (finding) return;
  const here = chat;
  const name = plain($("find-name").value);
  $("find-error").textContent = isName(name) ? "" : "A username is 3 to 32 letters, digits or underscores.";
  if (!isName(name)) return;
  finding = true;
  let wrong = "", there = true;
  try { there = await exists(name); } catch (err) { wrong = problem(err); } finally { finding = false; }
  if (chat !== here) return;
  $("find-error").textContent = there ? wrong : nobody(name);
  if (!there) missing = name;
  if (!there || wrong) { $("find-name").focus(); return drawTalks(); }
  $("find").reset();
  drawSoon();
  location.hash = name;
};
$("find-name").oninput = () => { $("find-error").textContent = missing = ""; drawTalks(); $("list").scrollTop = 0; };
// Choosing someone ends the search, also when their conversation is the one that is open.
$("talks").onclick = (e) => { if (e.target.closest("a")) { $("find").reset(); drawSoon(); } };
/** Up and Down go through the field and what stands below it. */
$("people").onkeydown = (e) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key], rows = [$("find-name"), ...$("list").querySelectorAll("a, #write-to:not([hidden])")];
  const next = step && rows[rows.indexOf(document.activeElement) + step];
  if (!next || !rows.includes(document.activeElement)) return;
  e.preventDefault();
  next.focus();
};

// Writing.

$("composer").onsubmit = (e) => {
  e.preventDefault();
  const body = $("body").value.trim();
  if (!body || tooLong() > 0) return;
  $("body").value = "";
  fitComposer();
  chat.send(open, body);
  toEnd();
  $("body").focus();
  move($("send").querySelector("svg"), ...fly);
};
// The keyboard of a phone stays open.
$("send").onmousedown = (e) => e.preventDefault();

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
  const over = tooLong() > 0;
  $("send").disabled = over || !box.value.trim();
  $("too-long").textContent = over ? "This is too long to send as one message. Split it up." : "";
}

// Staying at the end of the conversation, unless someone has gone up to read what is there.

const atEnd = () => { const s = $("scroll"); return s.scrollHeight - s.scrollTop - s.clientHeight < 60; };
let stays = true, room = 0;
function toEnd() { $("scroll").scrollTop = $("scroll").scrollHeight; stays = true; }
// The room gets smaller when a keyboard opens or the field grows. That scrolls too, but nobody has gone up.
$("scroll").onscroll = () => { if ($("scroll").clientHeight === room) stays = atEnd(); };
new ResizeObserver(() => { room = $("scroll").clientHeight; if (stays) toEnd(); }).observe($("scroll"));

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

/** The link of each conversation. It stays the same one, or a press on it would be lost when something new arrives. */
const rows = new Map();
function drawTalks() {
  const when = (peer) => chat.talks.get(peer).at(-1)?.at ?? 0;
  const peers = [...chat.talks.keys()].filter((p) => chat.talks.get(p).length).sort((a, b) => when(b) - when(a));
  const wanted = plain($("find-name").value), like = peers.filter((p) => plain(nameFor(p)).includes(wanted));
  const unread = peers.reduce((sum, peer) => sum + chat.unread(peer), 0);
  const focused = document.activeElement?.closest("#talks a");
  arrange($("talks"), like.map((peer) => {
    const last = chat.talks.get(peer).at(-1);
    const n = chat.unread(peer), online = chat.online.get(peer) ?? false;
    const name = el("strong", { className: "name" }, nameFor(peer));
    if (online) name.append(el("span", { className: "online" }, el("span", { className: "sr" }, " (online)")));
    if (!rows.has(peer)) rows.set(peer, el("a", { href: `#${peer}` }));
    const link = rows.get(peer);
    link.className = n ? "new" : "";
    link.ariaCurrent = peer === open ? "page" : null;
    link.replaceChildren(
      face(peer, online),
      name,
      el("time", {}, shortTime(last.at)),
      el("span", { className: "last" }, chat.typing.has(peer) ? "Writing…" : (last.mine ? "You: " : "") + last.body));
    if (n) link.append(el("span", { className: "count", ariaLabel: `${n} unread` }, String(n)));
    return link.parentElement ?? el("li", {}, link);
  }));
  // Moved to another place, it loses the focus.
  focused?.focus();
  const someone = isName(wanted) && !peers.includes(wanted) && wanted !== missing;
  $("write-to").hidden = !someone;
  if (someone) $("write-to").replaceChildren(el("span", { className: "face grey", ariaHidden: "true" }, icon("pen")), el("span", { className: "name" }, `Write to ${wanted}`));
  $("nobody-like").hidden = !wanted || someone || wanted === missing || like.length > 0;
  $("no-talks").hidden = peers.length > 0 || !chat.live || wanted !== "";
  document.title = unread ? `(${unread}) Blood chat` : "Blood chat";
}

/** What the last drawing showed: whose conversation, whether its history was complete, how many messages there were, and the last one. */
let drawn = null;
function drawMessages() {
  if (!open) return;
  $("peer-face").replaceChildren(face(open, chat.online.get(open)));
  $("peer-status").textContent = chat.typing.has(open) ? "Writing…" : chat.online.has(open) ? (chat.online.get(open) ? "Online" : "Offline") : "";
  const all = chat.talks.get(open) ?? [];
  const stay = atEnd();
  // For whoever reads further up, what is new comes below, and takes nothing away above.
  if (!stay && drawn?.peer === open) shown += all.length - drawn.count;
  const list = all.slice(-shown);
  $("earlier").hidden = all.length <= shown;
  $("empty").hidden = all.length > 0 || !chat.live;
  $("empty").textContent = isGone(open) ? "Nothing here." : `Nothing here yet. Write the first message to ${open}.`;

  // Elements stay with their message, so an outline can fill in and a screen reader hears only news.
  const upTo = chat.readByPeer.get(open) ?? 0, read = all.findLast((m) => m.mine && m.id <= upTo);
  // Only news moves: what comes after the last message, while the history before it was complete.
  const news = drawn?.peer === open && drawn.live && chat.live ? list.slice(list.indexOf(drawn.last) + 1).filter((m) => !m.el) : [];
  arrange($("messages"), list.map((m) => (m.el ??= bubble(m))));
  list.forEach((m, i) => {
    const before = list[i - 1], after = list[i + 1];
    const starts = !sameRun(before, m), ends = !sameRun(m, after);
    const newDay = !before || dayOf(before.at) !== dayOf(m.at);
    m.el.className = [m.mine ? "out" : "in", !m.id && !m.failed && "waiting", m.failed && "failed", starts && "starts", ends && "ends"].filter(Boolean).join(" ");
    m.el.querySelector(".day").textContent = newDay ? longDay(m.at) : "";
    m.el.querySelector(".sr").textContent = starts ? (m.mine ? "You: " : `${nameFor(open)}: `) : "";
    drawNote(m, ends || m === read, m.id <= upTo);
  });
  $("writing").hidden = !chat.typing.has(open);
  if (stay) toEnd();
  for (const m of news) move(m.el.querySelector("p"), ...(m.mine && !m.id ? rise($("composer").getBoundingClientRect().top - m.el.getBoundingClientRect().top) : slide(m.mine)));
  drawn = { peer: open, live: chat.live, count: all.length, last: list.at(-1) };
}

function bubble(m) {
  return el("li", {},
    el("div", { className: "day" }),
    el("p", {}, el("span", { className: "sr" }), el("span", { className: "body", dir: "auto" }, m.body)),
    el("div", { className: "note" }));
}

/** Below a message: why it wasn't sent, or when it was, and with a tick that the server has it, or two that it was read. */
function drawNote(m, shows, read) {
  const place = m.el.querySelector(".note"), text = note(m, shows), state = text && m.mine && m.id ? (read ? "read" : "sent") : null;
  const words = state ? { read: " Read", sent: " Sent" }[state] : "", before = place.textContent;
  if (before === text + words) return;
  place.replaceChildren(text);
  if (!state) return;
  const tick = icon(state);
  place.append(tick, el("span", { className: "sr" }, words));
  if (before === `${text} Sent`) move(tick, ...settle);
}

function note(m, shows) {
  if (m.failed === "no_such_user") return `Not sent. Nobody here is called ${m.to}.`;
  if (m.failed === "no_reply_yet") return `Not sent. You can write more once ${m.to} has answered.`;
  if (m.failed === "server_full") return "Not sent. This server has no room for more messages.";
  if (m.failed === "storage_full") return "Not sent. You have used all your space on this server.";
  if (m.failed) return "Not sent. The server refused this message.";
  return !shows ? "" : m.id ? clock.format(m.at) : "Sending…";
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

// With no conversation open, the vessels fill its place.
const rest = vessels($("rest"));
new ResizeObserver(() => {
  const { width: W, height: H } = $("none-open").getBoundingClientRect();
  if (!W) return;
  rest.lines.forEach(({ go, come, bend }, i) => {
    const gap = Math.min(18, H * .03), top = H * .16 + i * gap, bottom = H - top, end = Math.min(W - 60, 720) - i * gap;
    const turns = Math.max(60, end - (bottom - top) * .42), c = turns + (end - turns) / .75;
    go.setAttribute("d", `M-10 ${top}H${turns + 2}`);
    bend.setAttribute("d", `M${turns} ${top}C${c} ${top} ${c} ${bottom} ${turns} ${bottom}`);
    come.setAttribute("d", `M${turns + 2} ${bottom}H-10`);
  });
  rest.turn({ x1: 0, x2: 0, y1: H / 2 - 90, y2: H / 2 + 90 });
}).observe($("none-open"));

document.addEventListener("visibilitychange", () => {
  if (!chat || document.visibilityState !== "visible") return;
  chat.wake();
  draw();
});
addEventListener("online", () => chat?.wake());
