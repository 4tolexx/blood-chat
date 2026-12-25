// The page: draws what `Chat` knows and passes on what the person does.
// Text from people only ever goes in through `textContent`.
import { Chat } from "/chat.js";
import { BadServer, MIN_PASSWORD, forget, prepare, tidy } from "/keys.js";
import { Refused, changePassword, changeRecovery, logIn, recover, signUp } from "/account.js";

const $ = (id) => document.getElementById(id);
const MAX_BODY = 4096;
const SHOWN = 200;
/** Messages closer together than this, from one person, are drawn as one run. */
const RUN_MS = 5 * 60_000;

let chat = null;
let open = null;
let shown = SHOWN;
/** What the form at the door does: "login", "register" or "recover". */
let doing = "login";
/** Something to tell the person for a few seconds. */
let notice = "";
const drafts = new Map();

const WORDS = "A few unrelated words are easy to remember.";
const PROBLEMS = {
  wrong_login: "That username and password don’t match.",
  username_taken: "That username is taken. Choose another.",
  bad_username: "Use 3 to 32 letters, digits or underscores for the username.",
  short_password: `Use at least ${MIN_PASSWORD} characters for the password. ${WORDS}`,
  bad_recovery_key: "A recovery key has 8 groups of 4 letters and digits. Check that you have all of it.",
  wrong_recovery: "That username and recovery key don’t match.",
  too_many_attempts: "Too many attempts. Wait a minute, then try again.",
  offline: "Can’t reach the server. Check your connection and try again.",
};

/** What to tell the person about an error, whatever it was. */
function problem(e) {
  if (e instanceof BadServer) return "The server’s answer doesn’t fit your account, so we stopped to keep your keys safe. Nothing was changed. Try again later.";
  if (e instanceof Refused) return PROBLEMS[e.code] ?? "Something went wrong on the server. Try again.";
  console.error(e);
  return "Something went wrong in this page. Reload it and try again.";
}

// Accounts.

/** `unsent` counts the messages that a session ended too early for. */
function showDoor(unsent = 0) {
  const name = chat?.me;
  chat?.stop();
  chat = open = null;
  drafts.clear();
  history.replaceState(null, "", location.pathname);
  document.title = "Blood chat";
  $("messages").replaceChildren();
  $("talks").replaceChildren();
  $("body").value = "";
  $("settings").close();
  $("recovery").close();
  $("app").hidden = true;
  $("door").hidden = false;
  if (name) {
    // Whoever was just logged in has an account.
    $("account").reset();
    setDoing("login");
  }
  // So that nobody waits for it after typing a password. If it fails now, it is tried again then.
  prepare().catch(() => {});
  $("account-error").textContent = unsent ? `You were logged out before ${unsent === 1 ? "a message was" : `${unsent} messages were`} sent. Log in as ${name} in this tab to send ${unsent === 1 ? "it" : "them"}.` : "";
  $("username").focus();
}

function enter(user) {
  $("password").value = $("recovery-key").value = "";
  $("account-error").textContent = "";
  $("door").hidden = true;
  $("app").hidden = false;
  $("me").textContent = user.username;
  chat = new Chat(user.username, { changed: drawSoon, ended: showDoor });
  openFromAddress();
}

function setDoing(what) {
  doing = what;
  const login = what === "login", recovering = what === "recover";
  $("enter").textContent = { login: "Log in", register: "Create account", recover: "Set new password" }[what];
  $("question").textContent = { login: "New here?", register: "Already have an account?", recover: "Remembered it?" }[what];
  $("switch").textContent = login ? "Create an account" : "Log in";
  $("password-label").textContent = recovering ? "New password" : "Password";
  $("password").autocomplete = login ? "current-password" : "new-password";
  $("hint").textContent = recovering ? `Use at least ${MIN_PASSWORD} characters for the new password. ${WORDS}` : `Use 3 to 32 letters, digits or underscores for the name, and at least ${MIN_PASSWORD} characters for the password. ${WORDS}`;
  $("hint").hidden = login;
  for (const e of document.querySelectorAll(".recovering")) e.hidden = !recovering;
  $("recovery-key").required = recovering;
  $("forgot-way").hidden = !login;
  $("account-error").textContent = "";
}

$("switch").onclick = () => { setDoing(doing === "login" ? "register" : "login"); $("username").focus(); };
$("forgot").onclick = () => { setDoing("recover"); $("password").value = ""; $("username").focus(); };

$("account").onsubmit = async (e) => {
  e.preventDefault();
  // Taken now, because the form can be changed while we wait.
  const name = $("username").value, password = $("password").value;
  $("enter").disabled = true;
  $("account-error").textContent = "";
  try {
    const user = doing === "login" ? await logIn(name, password)
      : doing === "register" ? await signUp(name, password, showRecoveryKey)
      : await recover(name, $("recovery-key").value, password, showRecoveryKey);
    if (user) enter(user);
  } catch (e) {
    $("account-error").textContent = problem(e);
  } finally {
    $("enter").disabled = false;
  }
};

/** Shows a new recovery key. Answers true once the person has shown that they have it, false if they give up. */
function showRecoveryKey(key) {
  $("recovery-text").replaceChildren(...key.split("-").map((group) => el("span", {}, group)));
  $("recovery-error").textContent = "";
  $("copy").textContent = "Copy the key";
  $("copy").onclick = () => navigator.clipboard.writeText(key).then(() => { $("copy").textContent = "Copied"; }, () => { $("copy").textContent = "Couldn’t copy. Write it down instead."; });
  return new Promise((answer) => {
    let has = false;
    $("saved").onsubmit = (e) => {
      e.preventDefault();
      has = tidy($("last-group").value) === key.slice(-4);
      if (has) $("recovery").close();
      else $("recovery-error").textContent = "Those aren’t the last 4 characters of the key above.";
    };
    $("recovery").onclose = () => {
      $("saved").reset();
      $("recovery-text").replaceChildren();
      answer(has);
    };
    $("recovery").showModal();
  });
}
$("recovery-cancel").onclick = () => $("recovery").close();

// Your account.

$("settings-open").onclick = () => $("settings").showModal();
$("settings-close").onclick = () => $("settings").close();
$("settings").onclose = () => { $("change").reset(); $("settings-error").textContent = $("settings-done").textContent = ""; };

$("change").onsubmit = async (e) => {
  e.preventDefault();
  const buttons = [$("change-password"), $("change-recovery")];
  const old = $("old-password").value;
  $("settings-error").textContent = $("settings-done").textContent = "";
  for (const b of buttons) b.disabled = true;
  try {
    let done;
    if (e.submitter === $("change-recovery")) {
      done = (await changeRecovery(chat.me, old, showRecoveryKey)) && "Your new recovery key works from now on.";
    } else {
      await changePassword(chat.me, old, $("new-password").value);
      done = "Your password is changed. You are logged out everywhere else.";
    }
    if (done) { $("change").reset(); $("settings-done").textContent = done; }
  } catch (e) {
    $("settings-error").textContent = e.code === "wrong_login" ? "That isn’t your current password." : problem(e);
  } finally {
    for (const b of buttons) b.disabled = false;
  }
};

$("logout").onclick = async () => {
  const waiting = chat.outbox.size;
  if (waiting && !confirm("Some messages haven’t been sent yet. Log out and lose them?")) return;
  const leaving = chat;
  const status = await fetch("/logout", { method: "POST" }).then((r) => r.status, () => 0);
  // The server also closes our connection, which may have ended the session here before the answer came.
  const ended = chat !== leaving;
  if (!ended && status !== 204) return notify("Couldn’t log out. Try again.");
  leaving.forget();
  await forget().catch(() => {});
  if (!ended) showDoor();
};

function notify(text) {
  notice = text;
  drawSoon();
  setTimeout(() => { notice = ""; drawSoon(); }, 6000);
}

// Choosing a conversation. The address holds the name, so Back and Reload work.

function openFromAddress() {
  if (!chat) return;
  if (open) drafts.set(open, $("body").value);
  const name = location.hash.slice(1);
  open = /^[a-z0-9_]{3,32}$/.test(name) ? name : null;
  shown = SHOWN;
  $("app").classList.toggle("in-talk", open !== null);
  $("peer").textContent = open ?? "";
  $("messages").replaceChildren();
  $("body").value = drafts.get(open) ?? "";
  fitComposer();
  draw();
  $("scroll").scrollTop = $("scroll").scrollHeight;
  if (open && matchMedia("(pointer: fine)").matches) $("body").focus();
}

addEventListener("hashchange", openFromAddress);

$("find").onsubmit = (e) => {
  e.preventDefault();
  const name = $("find-name").value.trim().toLowerCase();
  const good = /^[a-z0-9_]{3,32}$/.test(name);
  $("find-error").textContent = good ? "" : "A username is 3 to 32 letters, digits or underscores.";
  if (!good) return;
  $("find-name").value = "";
  location.hash = name;
};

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
function drawSoon() {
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
    const name = el("strong", {}, peer);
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
  $("empty").textContent = `Nothing here yet. Write the first message to ${open}.`;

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
    m.el.querySelector(".sr").textContent = starts ? (m.mine ? "You: " : `${open}: `) : "";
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

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" });
const shortDay = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

function dayOf(at) { return new Date(at).toDateString(); }

function longDay(at) {
  if (dayOf(at) === dayOf(Date.now())) return "Today";
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  return dayOf(at) === yesterday.toDateString() ? "Yesterday" : day.format(at);
}

function shortTime(at) { return (dayOf(at) === dayOf(Date.now()) ? clock : shortDay).format(at); }

function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

// Coming back to the tab, or back online.

document.addEventListener("visibilitychange", () => {
  if (!chat || document.visibilityState !== "visible") return;
  chat.wake();
  draw();
});
addEventListener("online", () => chat?.wake());

const session = await fetch("/me").catch(() => null);
if (session?.ok) enter(await session.json());
else showDoor();
