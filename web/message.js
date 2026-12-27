// What stands in a message, and what a person does with it: answering, editing and deleting.
// Text from people only ever goes in through `textContent`.
import { clock, el, icon, longDate, move, nameFor } from "/look.js";

const $ = (id) => document.getElementById(id);
const GONE = "This message was deleted";
/** A finger that goes this far to the right answers the message under it. */
const PULL = 44;

let chat = null, open = null;
/** What the field is for when it isn't a new message: `{ type: "answer", n, from, to, edited }`, or `{ type: "edit", n,
    before }`, where `before` is what stood in the field. */
let answering = null;
/** Called after the text in the field was changed, and to show the message with a number. */
let fit, goTo;
/** Which message an element shows. */
const shown = new WeakMap();

export function prepare(how) { ({ fit, goTo } = how); }

/** Goes to a conversation, or to none, with what was in its field when it was left. */
export function turnTo(next, key, { text = "", answering: kept = null } = {}) {
  shut();
  chat = next;
  open = key;
  answering = kept;
  stop = null;
  $("body").value = text;
  drawAnswering();
  fit();
}

/** What is in the field, for `turnTo`. */
export const kept = () => ({ text: $("body").value, answering });

/** What stands in a message now, with what I changed and the server doesn't have yet. */
export function wordsOf(talk, m) {
  if (m.edited && m.body === undefined) return "This message was changed while you weren’t in the group";
  const change = talk.changes.get(m.n);
  if (m.deleted === "admin") return "Deleted by an admin";
  if (m.deleted || change?.type === "delete") return GONE;
  return (change?.type === "edit" ? change.body : m.body) ?? "";
}
/** Whether someone's words stand in it. */
export const speaks = (talk, m) => m.body !== undefined && !m.deleted && !m.hidden && talk.changes.get(m.n)?.type !== "delete";

// Drawing.

export function bubble(m) {
  const tool = (kind, label, name) => el("button", { type: "button", className: `round ${kind}`, ariaLabel: label, tabIndex: -1 }, icon(name));
  const li = el("li", {},
    el("div", { className: "day" }),
    el("div", { className: "by", ariaHidden: "true" }),
    el("p", {}, el("span", { className: "sr" }), el("span", { className: "body", dir: "auto" }),
      el("span", { className: "tools" }, tool("reply", "Reply", "reply"), tool("more", "More", "more"))),
    el("div", { className: "note" }));
  shown.set(li, m);
  return li;
}

/** Brings the text, the quote and the buttons of a message up to date. */
export function dress(talk, m) {
  const place = m.el.querySelector(".body"), words = wordsOf(talk, m), change = talk.changes.get(m.n);
  // Only when it differs, or a selection in it would be lost.
  if (place.textContent !== words) place.textContent = words;
  if (m.n) m.el.dataset.n = m.n;
  drawQuote(talk, m, place);
  m.el.querySelector(".more").hidden = !m.n || change !== undefined;
  m.el.querySelector(".reply").hidden = !m.n || change !== undefined || !speaks(talk, m) || !talk.writable;
}

function drawQuote(talk, m, place) {
  let button = m.el.querySelector(".quote");
  if (!m.quote || !speaks(talk, m)) return button?.remove();
  if (!button) place.before(button = el("button", { type: "button", className: "quote", tabIndex: -1 }, el("b"), el("span", { dir: "auto" })));
  const { who, text } = quoted(talk, m);
  if (button.firstChild.textContent !== who) button.firstChild.textContent = who;
  if (button.lastChild.textContent !== text) button.lastChild.textContent = text;
}

/** Whose words a message answers, and which. */
function quoted(talk, { n, quote }) {
  if (quote.n < talk.first) return { who: "", text: "An earlier message" };
  const to = chat.find(open, quote.n);
  if (!to) return { who: "", text: "…" };
  if (to.missing) return { who: "", text: "An earlier message" };
  if (to.hidden) return { who: "", text: "You deleted this message for yourself" };
  const who = speaks(talk, to) ? whose(to) : "", all = wordsOf(talk, to);
  // The part was one of the text before an edit.
  const text = who && !talk.changes.has(to.n) && !(to.edited > n) ? part(all, quote.from, quote.to) : all;
  return { who, text };
}

const whose = (m) => (m.mine ? "You" : nameFor(m.by));
/** The characters from `from` to before `to`, or all when there is no such part. */
const part = (text, from, to) => (to && [...text].slice(from, to).join("")) || text;

/** When it was edited, for beside its time, or null. */
export function editedMark(talk, m) {
  return m.edited && speaks(talk, m) ? el("span", { className: "edited", title: `Edited on ${longDate.format(m.edited_at)} at ${clock.format(m.edited_at)}` }, "edited") : null;
}

// Going through the messages. Only one of them is a stop for the Tab key, or the way to the field would be as long as
// the conversation. Up and Down go on from there.

let stop = null;
const buttons = (li) => [...li.querySelectorAll("p button")].filter((b) => !b.hidden);
/** Makes `li` the one that Tab stops at. Without it that is the one with the focus, or else the last one. */
export function stopAt(li) {
  const next = li ?? (stop?.contains(document.activeElement) && buttons(stop).length ? stop : [...$("messages").children].findLast((e) => buttons(e).length));
  if (stop && stop !== next) for (const b of stop.querySelectorAll("p button")) b.tabIndex = -1;
  stop = next ?? null;
  if (stop) for (const b of buttons(stop)) b.tabIndex = 0;
}
$("messages").addEventListener("focusin", (e) => { const li = e.target.closest("li"); if (li) stopAt(li); });
$("messages").onkeydown = (e) => {
  const step = { ArrowUp: "previousElementSibling", ArrowDown: "nextElementSibling" }[e.key], from = document.activeElement?.closest("#messages li");
  if (!step || !from) return;
  e.preventDefault();
  const reply = document.activeElement.classList.contains("reply");
  for (let li = from[step]; li; li = li[step]) {
    const there = buttons(li), next = (reply && there.find((b) => b.classList.contains("reply"))) || there.at(-1);
    if (next) return next.focus();
  }
};
/** Gives the focus to a message, for whoever has no mouse. */
function backTo(n) {
  const li = $("messages").querySelector(`[data-n="${n}"]`), last = li && buttons(li).at(-1);
  if (last) last.focus({ preventScroll: true });
  else $("body").focus();
}

/** Shows where a message is, after a jump. */
export function point(m) {
  m.el.scrollIntoView({ block: "center" });
  backTo(m.n);
  move(m.el.querySelector("p"), [{ scale: 1 }, { scale: 1.06, offset: .2 }, { scale: 1, offset: .4 }, { scale: 1.03, offset: .55 }, { scale: 1 }], { duration: 700, delay: 100 });
}

// With a finger there is nothing to hover: a tap or a selection shows the buttons, and pulling a message to the right answers it.

function pick(li) {
  for (const other of $("messages").querySelectorAll(".picked")) if (other !== li) other.classList.remove("picked");
  li?.classList.add("picked");
}
document.addEventListener("selectionchange", () => {
  const selection = getSelection();
  if (selection.isCollapsed) return;
  const li = selection.anchorNode.parentElement?.closest("#messages li");
  if (li) pick(li);
});
let pull = null;
$("messages").addEventListener("pointerdown", (e) => {
  const p = e.target.closest("p");
  // The press must not end the selection that it is about.
  if (e.target.closest(".tools")) e.preventDefault();
  else if (p && e.pointerType === "touch") pull = { p, x: e.clientX, y: e.clientY, by: 0 };
});
$("messages").addEventListener("pointermove", (e) => {
  if (!pull || Math.abs(e.clientY - pull.y) > 30 || rowOf(pull.p).querySelector(".reply").hidden) return;
  pull.by = Math.max(0, Math.min(72, e.clientX - pull.x));
  pull.p.style.translate = `${pull.by}px`;
});
for (const event of ["pointerup", "pointercancel"]) $("messages").addEventListener(event, () => {
  if (!pull) return;
  const { p, by } = pull;
  pull = null;
  p.style.translate = "";
  if (by) move(p, [{ translate: `${by}px` }, { translate: "0" }], { duration: 220, easing: "cubic-bezier(.2, .9, .3, 1.1)" });
  if (event === "pointerup" && by > PULL) answer(rowOf(p));
});
const rowOf = (node) => node.closest("li");

$("messages").onclick = (e) => {
  const li = e.target.closest("li"), button = e.target.closest("button");
  if (!li) return;
  if (button?.classList.contains("reply")) answer(li);
  else if (button?.classList.contains("more")) offer(li, button);
  else if (button) goTo(shown.get(li).quote.n);
  else if (getSelection().isCollapsed) pick(li.classList.contains("picked") ? null : li);
};

// Answering and editing. What it is about stands above the field.

function answer(li) {
  const { n, edited } = shown.get(li);
  giveUp();
  answering = { type: "answer", n, edited, ...selected(li.querySelector(".body")) };
  getSelection().removeAllRanges();
  pick(null);
  drawAnswering();
  $("body").focus();
}

/** Which characters of a text are selected, without the spaces around them. Both are 0 when none or all are. */
function selected(place) {
  const all = { from: 0, to: 0 }, selection = getSelection(), text = place.firstChild;
  if (!text || selection.isCollapsed || !selection.containsNode(text, true)) return all;
  const range = selection.getRangeAt(0);
  let start = range.startContainer === text ? range.startOffset : 0, end = range.endContainer === text ? range.endOffset : text.length;
  const words = text.data.slice(start, end);
  start += words.length - words.trimStart().length;
  end -= words.length - words.trimEnd().length;
  if (start >= end || (start === 0 && end === text.length)) return all;
  const count = (upTo) => [...text.data.slice(0, upTo)].length;
  return { from: count(start), to: count(end) };
}

function edit(li) {
  const { n } = shown.get(li), text = wordsOf(chat.talks.get(open), shown.get(li));
  giveUp();
  answering = { type: "edit", n, before: $("body").value };
  write(text);
  drawAnswering();
  $("body").focus();
  $("body").setSelectionRange(text.length, text.length);
}

function write(text) {
  $("body").value = text;
  fit();
}

/** Two texts for one field. */
const both = (a, b) => [a, b].filter((t) => t.trim()).join("\n");
/** Whether what is answered or edited can't be any more. */
function isLost({ n }) {
  const to = chat.find(open, n);
  return to !== null && (to.missing || !speaks(chat.talks.get(open), to));
}

/** Ends an answer or an edit. What was in the field before an edit comes back, and an edit that has lost its message stays there. */
function giveUp() {
  const was = answering;
  answering = null;
  if (was?.type === "edit") write(isLost(was) ? both(was.before, $("body").value) : was.before);
  drawAnswering();
  return was;
}

/** Above the field: what is answered or edited, as it is now. */
export function drawAnswering() {
  $("answering").hidden = !answering;
  if (!answering) return;
  const talk = chat.talks.get(open), to = chat.find(open, answering.n), edits = answering.type === "edit";
  $("answering").className = to?.mine ? "out" : "in";
  // A part belongs to the text that it was chosen from.
  if (to && to.edited !== answering.edited) Object.assign(answering, { from: 0, to: 0, edited: to.edited });
  $("answering-who").textContent = edits ? "Edit your message" : !to || to.missing ? "" : to.mine ? "Your message" : nameFor(to.by);
  $("answering-what").textContent = !to ? "…" : isLost(answering) ? wordsOf(talk, { ...to, deleted: to.deleted ?? "author" }) : edits ? wordsOf(talk, to) : part(wordsOf(talk, to), answering.from, answering.to);
  $("unanswer").ariaLabel = edits ? "Don’t edit this message" : "Don’t reply to this message";
}

/** Sends `body` as what it is meant to be. Returns what the field holds then, or null when nothing was sent. */
export function submit(body) {
  const was = answering, lost = was && isLost(was);
  if (was?.type === "edit") {
    if (lost) {
      $("too-long").textContent = LOST;
      return null;
    }
    if (body !== wordsOf(chat.talks.get(open), chat.find(open, was.n) ?? {})) chat.edit(open, was.n, body);
  } else chat.send(open, body, was && !lost ? { n: was.n, from: was.from, to: was.to } : undefined);
  answering = null;
  drawAnswering();
  return was?.before ?? "";
}
/** Whether the field holds an edit. */
export const edits = () => answering?.type === "edit";

const LOST = "Not changed. The message was deleted.";
/** Why the server refused an edit or a deletion. */
export function whyNot({ type, to }, code) {
  if (type === "delete") return "Not deleted. The server refused it.";
  return { no_such_message: LOST, no_reply_yet: `Not changed. You can change more once ${nameFor(to)} has answered.`, storage_full: "Not changed. You have used all your space on this server.",
    server_full: "Not changed. This server has no room for more messages.", no_such_user: "Not changed. The other account was deleted.", no_such_conversation: "Not changed. You are no longer in this group." }[code] ?? "Not changed. The server refused it.";
}
/** Puts the text of a refused edit back, beside whatever is being written: a draft as `turnTo` takes it. */
export function giveBack({ text = "", answering: now = null } = {}, body) {
  return now?.type === "edit" ? { text, answering: { ...now, before: both(body, now.before) } } : { text: both(body, text), answering: now };
}

$("unanswer").onclick = () => { giveUp(); $("body").focus(); };

// The menu of one message.

let about = null;
function offer(li, button) {
  if (about === li) return shut();
  shut();
  const m = shown.get(li), talk = chat.talks.get(open), speaking = speaks(talk, m);
  about = li;
  $("act-edit").hidden = !m.mine || !speaking || !talk.writable;
  $("act-delete").hidden = !speaking || !talk.inside || !(m.mine || talk.role === "admin");
  const menu = $("actions");
  menu.hidden = false;
  button.ariaExpanded = "true";
  li.classList.add("offers");
  // Below the button, or above it where there is no room, and never outside of the window.
  const { left, top, bottom } = button.getBoundingClientRect(), { offsetWidth: w, offsetHeight: h } = menu, gap = 8;
  menu.style.left = `${Math.max(gap, Math.min(left, innerWidth - w - gap))}px`;
  menu.style.top = `${Math.max(gap, bottom + h + gap > innerHeight ? top - h - 4 : bottom + 4)}px`;
  choices()[0].focus({ preventScroll: true });
}
const choices = () => [...$("actions").children].filter((b) => !b.hidden);

/** Closes the menu, and says which message it was about. */
function shut() {
  const li = about;
  about = null;
  $("actions").hidden = true;
  li?.classList.remove("offers");
  li?.querySelector(".more").removeAttribute("aria-expanded");
  return li;
}
for (const event of ["pointerdown", "focusin"]) document.addEventListener(event, (e) => { if (about && !$("actions").contains(e.target) && !e.target.closest?.(".more")) shut(); });
$("scroll").addEventListener("scroll", () => { if (about) shut(); });
addEventListener("resize", shut);
$("actions").onkeydown = (e) => {
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key], all = choices();
  if (e.key === "Tab") return backTo(shown.get(shut()).n);
  if (!step) return;
  e.preventDefault();
  all.at((all.indexOf(document.activeElement) + step) % all.length).focus();
};
$("act-edit").onclick = () => edit(shut());
$("act-hide").onclick = () => { chat.hide(open, shown.get(shut()).n); $("body").focus(); };
$("act-delete").onclick = () => {
  const li = shut(), { n } = shown.get(li), here = chat, key = open;
  // The window gives the focus back to where it was.
  backTo(n);
  $("remove").returnValue = "";
  $("remove").onclose = () => { if ($("remove").returnValue === "yes" && chat === here) here.remove(key, n); };
  $("remove").showModal();
};
/** Closes the menu and the question, as when Back leads to another conversation. */
export function close() {
  shut();
  $("remove").close();
}

// Escape closes the menu first, and then ends the answer or the edit.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.isComposing) return;
  if (about) return backTo(shown.get(shut()).n);
  if (!answering || !(document.activeElement === document.body || $("talk").contains(document.activeElement))) return;
  const was = giveUp();
  if (was.type === "edit") backTo(was.n);
});
