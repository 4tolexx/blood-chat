// Groups: making one, its window, and what is said about it in a conversation.
// Text from people only ever goes in through `textContent`. The name of a group stands in a `bdi`, or between two marks
// that do the same, so that writing from right to left stays in its place.
import { isPerson } from "/account.js";
import { el, face, icon, isGone, isGroup, nameFor } from "/look.js";
import { problem } from "/words.js";

const $ = (id) => document.getElementById(id);
const MOST_PEOPLE = 50;
const MAX_NAME = 128;

let chat = null, open = null;

/** Goes to a conversation, or to none. */
export function turnTo(next, key) {
  if (next !== chat) $("making").close();
  if (key !== open || next !== chat) for (const id of ["group", "sure"]) $(id).close();
  chat = next;
  open = key;
}

/** Leaves nothing of them in the page. */
export function end() {
  for (const id of ["making-people", "making-done", "making-name-again", "group-people", "group-asked", "group-title", "sure-title", "sure-text"]) $(id).replaceChildren();
  for (const id of ["making-form", "group-add", "group-rename-form"]) $(id).reset();
  for (const id of ["making-error", "group-error", "group-done"]) $(id).textContent = "";
}

const people = (n) => (n === 1 ? "1 person" : `${n} people`);
/** Without the marks for a direction that a name can hold itself, because one of them would end ours. */
const isolated = (name) => `\u2068${name.replace(/[\u202a-\u202e\u2066-\u2069]/g, "")}\u2069`;
/** Below the name of a group: how many are in it. */
export const count = (talk) => (talk.inside ? people(talk.members.size) : "");
export const asks = (talk) => `${nameFor(talk.invitedBy)} invites you to ${isolated(talk.name)}. ${talk.size === 1 ? "1 person is" : `${talk.size} people are`} in it.`;

/** What happened to a group, in words. */
export function tell({ kind, by, user, body }, me) {
  const who = by === me ? "You" : nameFor(by), whom = user === me ? "you" : nameFor(user ?? "");
  switch (kind) {
    case "created": return `${who} made the group “${isolated(body)}”`;
    case "renamed": return `${who} changed the name to “${isolated(body)}”`;
    case "added": return `${who} added ${whom}`;
    case "removed": return `${who} removed ${whom}`;
    case "promoted": return `${who} made ${whom} an admin`;
    case "joined": return `${who} joined`;
    default: return `${who} left${!user ? "" : user === me ? ". You are an admin now" : `. ${whom} is an admin now`}`;
  }
}

/** A change, in the middle of the conversation. */
export const line = () => el("li", { className: "change" }, el("div", { className: "day" }), el("div", { className: "what" }));
export function dress(event, me) {
  const place = event.el.querySelector(".what"), words = tell(event, me);
  if (place.textContent !== words) place.textContent = words;
}

/** The name above a conversation. That of a group I am in opens its window. */
export function drawTitle(place, talk, name) {
  const opens = talk?.kind === "group" && talk.inside, there = place.firstElementChild;
  if (place.textContent === name && (there?.tagName === "BUTTON") === opens) return;
  if (opens && there?.tagName === "BUTTON") there.firstElementChild.textContent = name;
  else place.replaceChildren(opens ? el("button", { type: "button", className: "plain", ariaHasPopup: "dialog", onclick: show }, el("bdi", {}, name)) : el("bdi", {}, name));
}

/** Why the server said no. */
function why(code, name) {
  return {
    no_such_user: `Nobody here is called ${name}.`,
    already_member: `${name} is in the group already.`,
    declined: `${name} can’t be asked again.`,
    group_full: `The group is full. ${MOST_PEOPLE} people fit in, with those who are asked.`,
    no_reply_yet: `You have asked ${name} into 5 groups. They have to write to you before you can ask again.`,
    not_allowed: "Only admins can do that.",
    no_such_conversation: "You are no longer in this group.",
    bad_name: "That name can’t be used. Choose another.",
    storage_full: "You have used all your space on this server.",
    server_full: "This server has no room for more.",
    offline: "The connection was lost. Look whether it worked, then try again.",
  }[code] ?? "The server refused it.";
}

/** The name in a field as the server takes it, or null after saying what is wrong with it. */
function nameIn(field, error) {
  const name = $(field).value.replace(/\p{Cc}+/gu, " ").trim();
  $(error).textContent = !name ? "Give the group a name." : new TextEncoder().encode(name).length > MAX_NAME ? "That name is too long." : "";
  if (!$(error).textContent) return name;
  $(field).focus();
  return null;
}

/** The username in a field, or null after saying that nobody has it. */
async function personIn(field, error) {
  const name = $(field).value.trim().toLowerCase(), here = chat;
  $(error).textContent = "";
  if (!name) return null;
  let wrong = "";
  if (!/^[a-z0-9_]{3,32}$/.test(name)) wrong = "A username is 3 to 32 letters, digits or underscores.";
  else if (name === here.me) wrong = "You are in it already.";
  else try { if (!here.talks.get(name)?.latest && !(await isPerson(name))) wrong = `Nobody here is called ${name}.`; } catch (e) { wrong = problem(e); }
  if (chat !== here) return null;
  $(error).textContent = wrong;
  if (!wrong) return name;
  $(field).focus();
  return null;
}

// Making one.

$("group-new").onclick = () => {
  const known = [...chat.talks.values()].filter((t) => t.kind === "pair" && t.latest && t.key !== chat.me && !isGone(t.key)).sort((a, b) => b.latest.at - a.latest.at);
  end();
  $("making-people").replaceChildren(...known.map((t) => choice(t.key)));
  $("making-form").hidden = false;
  $("making-end").hidden = true;
  $("making").showModal();
  $("making-name").focus();
};
$("making-close").onclick = () => $("making").close();

const choice = (name, checked = false) => el("label", { className: "pick" }, el("input", { type: "checkbox", value: name, checked }), face(name), el("span", {}, name));
const chosen = () => [...$("making-people").querySelectorAll(":checked")].map((e) => e.value);

async function choose() {
  const name = await personIn("making-who", "making-error");
  if (!name) return false;
  const there = [...$("making-people").querySelectorAll("input")].find((e) => e.value === name);
  if (there) there.checked = true;
  else $("making-people").prepend(choice(name, true));
  $("making-who").value = "";
  $("making-who").focus();
  return true;
}
$("making-add").onclick = choose;
// Enter in this field is for the person in it. The group is made with the button.
$("making-who").onkeydown = (e) => {
  if (e.key !== "Enter" || e.isComposing) return;
  e.preventDefault();
  choose();
};

let making = false;
$("making-form").onsubmit = async (e) => {
  e.preventDefault();
  const name = nameIn("making-name", "making-error"), here = chat;
  if (name === null || making) return;
  // Someone typed a name and forgot the button beside it.
  if ($("making-who").value.trim() && !(await choose())) return;
  if (making || chat !== here || !$("making").open) return;
  // Those who are added at once come first, so that whoever is asked reads the right number of people.
  const known = (n) => Boolean(here.talks.get(n)?.latest), names = chosen().sort((a, b) => known(b) - known(a));
  if (names.length >= MOST_PEOPLE) { $("making-error").textContent = `${MOST_PEOPLE} people fit in a group, with you.`; return; }
  making = true;
  const made = await here.ask("create", { name });
  making = false;
  if (chat !== here) return;
  if (made.code) { $("making-error").textContent = why(made.code); return; }
  $("making-form").hidden = true;
  $("making-end").hidden = false;
  $("making-name-again").replaceChildren(el("bdi", {}, name));
  const rows = names.map((n) => el("li", {}, face(n), el("div", {}, el("b", {}, n), el("p", {}, "…"))));
  $("making-done").replaceChildren(...rows);
  $("making-open").onclick = () => { $("making").close(); location.hash = `group-${made.conversation}`; };
  $("making-open").focus();
  for (const [i, user] of names.entries()) {
    const came = await here.ask("add", { conversation: made.conversation, user });
    rows[i].querySelector("p").textContent = came.code ? why(came.code, user) : came.n ? "Added" : "Invited";
  }
};

// The window of one.

function show() {
  $("group-error").textContent = $("group-done").textContent = "";
  $("group-add").reset();
  $("group-rename").open = false;
  drawn = "";
  draw();
  $("group").showModal();
}
$("group-close").onclick = () => $("group").close();
$("group-rename").ontoggle = () => { if ($("group-rename").open) { $("group-name").value = chat.talks.get(open).name; $("group-name").focus(); } };

/** What the window shows, so that it is only drawn again when that changes. */
let drawn = "";
export function draw() {
  const talk = chat?.talks.get(open);
  if (!talk || !isGroup(open)) return;
  if (!talk.inside) { for (const id of ["group", "sure"]) $(id).close(); return; }
  const leads = talk.role === "admin", members = [...talk.members], now = JSON.stringify([talk.name, leads, members.map(([name, { role }]) => [name, role]), talk.invited]);
  if (now === drawn) return;
  drawn = now;
  const at = document.activeElement, was = at?.closest("#group [data-user]") && [at.closest("[data-user]").dataset.user, at.className];
  $("group-title").replaceChildren(el("bdi", {}, talk.name));
  $("group-people").replaceChildren(...members.map(([name, { role }]) => {
    const mine = name === chat.me, what = [mine && "You", role === "admin" && "Admin"].filter(Boolean).join(", ");
    const li = row(name, what);
    if (leads && !mine) {
      const can = el("span", { className: "can" });
      if (role !== "admin") can.append(act("promote", "Make admin", name));
      can.append(act("remove", "Remove", name));
      li.append(can);
    }
    return li;
  }));
  $("group-waiting").hidden = !talk.invited.length;
  $("group-asked").replaceChildren(...talk.invited.map((name) => {
    const li = row(name, "");
    li.append(act("back", "Take back", name));
    return li;
  }));
  for (const id of ["group-add", "group-rename"]) $(id).hidden = !leads;
  if (was) ($("group").querySelector(`[data-user="${was[0]}"] [class="${was[1]}"]`) ?? $("group-title")).focus();
}
function row(name, what) {
  const li = el("li", {}, face(name, chat.online.get(name)), el("div", {}, el("b", {}, nameFor(name)), ...(what ? [el("p", {}, what)] : [])));
  li.dataset.user = name;
  return li;
}
const act = (kind, label, name) => el("button", { type: "button", className: `plain ${kind}`, ariaLabel: `${label}: ${nameFor(name)}` }, label);

/** Asks the server, and says below what came of it. */
async function change(type, what, done, name) {
  const here = chat, key = open;
  $("group-error").textContent = $("group-done").textContent = "";
  const came = await here.ask(type, { conversation: here.talks.get(key).id, ...what });
  if (chat !== here || open !== key) return false;
  if (came.code) $("group-error").textContent = why(came.code, name);
  else $("group-done").textContent = done(came);
  return !came.code;
}

$("group-add").onsubmit = async (e) => {
  e.preventDefault();
  $("group-done").textContent = "";
  const user = await personIn("group-who", "group-error");
  if (user && (await change("add", { user }, ({ n }) => (n ? `${user} was added.` : `${user} was invited.`), user))) $("group-who").value = "";
};
$("group-rename-form").onsubmit = async (e) => {
  e.preventDefault();
  const name = nameIn("group-name", "group-error");
  if (name !== null && (await change("rename", { name }, () => ""))) $("group-rename").open = false;
};

$("group-people").onclick = async (e) => {
  const button = e.target.closest("button");
  if (!button) return;
  const user = button.closest("li").dataset.user, called = nameFor(user);
  if (button.classList.contains("remove")) {
    if (await sure(`Remove ${called}?`, "They can still read what was said while they were here, and nothing that comes after.", "Remove them")) change("remove", { user }, () => `${called} was removed.`, called);
  } else if (await sure(`Make ${called} an admin?`, "Admins add and remove people, change the name, and can delete every message. You can’t take it back, except by removing them.", "Make them an admin")) change("promote", { user }, () => `${called} is an admin now.`, called);
};
$("group-asked").onclick = (e) => {
  const button = e.target.closest("button"), user = button?.closest("li").dataset.user;
  if (user) change("remove", { user }, () => `${user} is no longer asked.`, user);
};
$("group-leave").onclick = async () => {
  const talk = chat.talks.get(open), leads = [...talk.members].filter(([, { role }]) => role === "admin").length;
  const heir = talk.role === "admin" && leads === 1 && talk.members.size > 1 ? " You are its only admin, so whoever has been here longest becomes one." : "";
  if (await sure("Leave this group?", `You can still read what was said while you were here. To come back, someone has to invite you.${heir}`, "Leave it")) change("remove", { user: chat.me }, () => "");
};

/** Asks before something that can't be undone. */
function sure(question, more, yes) {
  $("sure-title").textContent = question;
  $("sure-text").textContent = more;
  $("sure-yes").textContent = yes;
  $("sure").returnValue = "";
  $("sure").showModal();
  return new Promise((done) => { $("sure").onclose = () => done($("sure").returnValue === "yes"); });
}
