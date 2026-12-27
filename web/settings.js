// The window about the person's own account.
import { addresses, askForLink, changeEmail, changePassword, changeRecovery, deleteAccount, disconnect, endOtherSessions, endSession, Refused, sessions, wayTo, wayToProve } from "/account.js";
import { forget } from "/keys.js";
import { dayOf, el, face, icon, longDate, say } from "/look.js";
import { showRecoveryKey } from "/recovery-key.js";
import { notify } from "/talk.js";
import { PROBLEMS, problem } from "/words.js";

const $ = (id) => document.getElementById(id);

let chat = null;
/** Whether this server sends email, and the other services to log in with that it offers. */
let mails = false, logins = [];
/** What to do once the person has logged out, or their account is gone. */
let loggedOut, deleted;

export function begin(next, offered, then) {
  chat = next;
  ({ mails, logins } = offered);
  ({ loggedOut, deleted } = then);
  $("me").textContent = chat.me;
  $("self").replaceChildren(face(chat.me));
  showWays();
}

/** Leaves nothing of the account in the page. */
export function end() {
  chat = null;
  close();
  for (const id of ["me", "self", "email-now", "sessions", "places"]) $(id).replaceChildren();
  begun(null);
}

// The menu behind the person's own circle.

function shut() {
  $("menu").hidden = true;
  $("self").ariaExpanded = "false";
}
$("self").onclick = () => {
  $("menu").hidden = !$("menu").hidden;
  $("self").ariaExpanded = String(!$("menu").hidden);
};
/** Whether something is neither in the menu nor the circle that opens it. */
const beside = (e) => !$("menu").contains(e.target) && !$("self").contains(e.target);
for (const event of ["pointerdown", "focusin"]) document.addEventListener(event, (e) => { if (beside(e)) shut(); });
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || $("menu").hidden) return;
  shut();
  $("self").focus();
});

// The window. Each part has a form or a button of its own, and says itself what happened.

const parts = [...$("settings").querySelectorAll("details")], partOf = (name) => parts.find((p) => p.dataset.part === name);

export function open(name) {
  // The window gives the focus back to where it was, and the menu will be gone.
  $("self").focus();
  shut();
  $("settings").showModal();
  $("settings").scrollTop = 0;
  if (name) partOf(name).open = true;
  showWays();
  showSessions();
}
/** Closes the window and the menu, as when Back leads to another conversation. */
export function close() {
  shut();
  $("settings").close();
}
$("settings-open").onclick = () => open();
$("settings-close").onclick = () => $("settings").close();
$("settings").onclose = () => {
  for (const form of $("settings").querySelectorAll("form")) form.reset();
  keepAccount();
  for (const part of parts) part.open = false;
  for (const words of $("settings").querySelectorAll(".error, [role=status]")) words.textContent = "";
};
/** A press beside the window closes it, unless it began inside, as when selecting a text. */
let outside = false;
$("settings").onpointerdown = (e) => {
  const { left, right, top, bottom } = $("settings").getBoundingClientRect();
  outside = e.clientX < left || e.clientX > right || e.clientY < top || e.clientY > bottom;
};
$("settings").onclick = (e) => { if (outside && e.target === $("settings")) $("settings").close(); };
// Opening one part closes another above it, which moves this one.
for (const part of parts) part.ontoggle = () => { if (part.open) part.scrollIntoView({ block: "nearest" }); };

/** Says how something went: beside its button, or at the top of the page if the window was closed meanwhile. */
const tell = (id, words) => ($("settings").open ? say(id, words) : notify(words));
/** For whatever takes a while, because someone else may be logged in by the time it is done. `here` says whether the
    same person still has the window open. */
function asking() {
  const who = chat, here = () => chat === who && $("settings").open;
  return { here, tell: (id, words) => { if (chat === who) tell(id, words); } };
}
/** A button loses the focus while it can't be pressed. */
const refocus = (button) => { if (document.activeElement === document.body) button.focus(); };

/** What each form does with the current password. Answers what to say. */
const changes = {
  password: async (old) => {
    await changePassword(chat.me, old, $("new-password").value);
    return "Your password is changed. You are logged out everywhere else.";
  },
  key: async (old, here) => ((await changeRecovery(chat.me, old, async (key, name) => here() && showRecoveryKey(key, name))) ? "Your new recovery key works from now on." : ""),
  email: async (old) => {
    const email = $("new-email").value.trim();
    if (!email) throw new Refused("bad_email");
    await changeEmail(chat.me, old, email);
    return `We sent a link to ${email}. It replaces your address once you open it.`;
  },
  google: async (old, here) => {
    if (!connected) {
      const way = await wayTo("google", chat.me, old);
      if (!here()) return "";
      begun("google");
      location.assign(way);
      return "";
    }
    await disconnect(chat.me, old, "google");
    await showWays();
    return "Google is disconnected. You are logged out everywhere else.";
  },
};
const buttons = Object.keys(changes).map((name) => $(`${name}-form`).querySelector("button:not([type=button])"));
for (const [name, change] of Object.entries(changes)) $(`${name}-form`).onsubmit = async (e) => {
  e.preventDefault();
  const { here, tell } = asking();
  $(`${name}-error`).textContent = $(`${name}-done`).textContent = "";
  // One at a time: a change of password while another is under way would leave one of them with the old one.
  for (const b of buttons) b.disabled = true;
  try {
    const done = await change($(`${name}-form`).querySelector("[autocomplete=current-password]").value, here);
    if (!done) return;
    if (here()) $(`${name}-form`).reset();
    tell(`${name}-done`, done);
  } catch (e) {
    tell(`${name}-error`, e.code === "wrong_login" ? "That isn’t your current password." : problem(e));
  } finally {
    for (const b of buttons) b.disabled = false;
    if (here()) refocus(e.submitter);
  }
};

$("ask-password").onclick = async () => {
  const { tell } = asking();
  $("password-error").textContent = $("password-done").textContent = "";
  try { await askForLink("forgot", chat.me); tell("password-done", "A link is on its way to your email address. Open it in this browser."); }
  catch (e) { tell("password-error", problem(e)); }
};

/** Whether Google can log in to this account. */
let connected = false;
/** Shows the ways into the account: a password, the confirmed address, and Google. */
async function showWays() {
  const here = chat, ways = await addresses(), email = ways?.email;
  if (!ways || here !== chat) return;
  connected = ways.logins.includes("google");
  $("no-password").hidden = ways.password;
  $("ask-password").hidden = !mails || !email;
  $("password-form").hidden = !ways.password;
  $("password-now").textContent = ways.password ? "Change it" : "You have none";
  // These need the current password.
  partOf("key").hidden = !ways.password;
  partOf("email").hidden = !ways.password || !mails || !email;
  partOf("google").hidden = !ways.password || !logins.includes("google");
  $("email-now").textContent = email ?? "";
  $("google-state").textContent = connected ? "Connected" : "Not connected";
  $("google-now").textContent = connected ? "You can log in with Google. Disconnecting it needs your current password, and logs you out everywhere else." : "Connect Google to log in without typing your password. This needs your current password once.";
  $("change-google").textContent = connected ? "Disconnect Google" : "Connect Google";
}

/** Which part someone left for Google from. Their browser opens a new page when they come back. */
const LEFT_FROM = "part";
function begun(name) { try { name ? sessionStorage.setItem(LEFT_FROM, name) : sessionStorage.removeItem(LEFT_FROM); } catch { /* Then the window opens without a part. */ } }
let from = null;
/** Someone is back from Google: opens the window where they left it. */
export function reopen() {
  try { from = sessionStorage.getItem(LEFT_FROM); } catch { from = null; }
  if (!partOf(from)) from = "google";
  begun(null);
  open(from);
}
/** Goes on after the visit, which either proved who is there or connected Google. */
export async function back(stage) {
  await showWays();
  if (stage === "proved") askToDelete(true);
  else tell("google-done", "Google is connected. You can log in with it from now on.");
}
export const failed = (words) => tell(`${from}-error`, words);

/** When a session was used. The server notes that once an hour, so the time of day would promise too much. */
const dayWords = (at) => (dayOf(at) === dayOf(Date.now()) ? "today" : dayOf(at) === dayOf(Date.now() - 86_400_000) ? "yesterday" : longDate.format(at));

/** Lists where the account is logged in. */
async function showSessions() {
  const { here } = asking(), all = await sessions();
  if (!here()) return;
  if (!all) { $("sessions-error").textContent = PROBLEMS.offline; return; }
  $("places").textContent = all.length === 1 ? "Only here" : `${all.length} places`;
  $("sessions").replaceChildren(...all.map((s) => {
    const name = s.browser || "A browser we don’t know";
    const about = [s.current ? "This browser" : `Last used ${dayWords(s.last_used)}`, s.address && `from ${s.address}`, `logged in ${dayWords(s.first_used)}`].filter(Boolean).join(", ");
    const row = el("li", {}, el("span", { className: "thing" }, icon(/iPhone|iPad|Android/.test(name) ? "phone" : "laptop")), el("div", {}, el("strong", {}, name), el("p", {}, about)));
    if (!s.current) row.append(el("button", { type: "button", className: "plain", ariaLabel: `Log out ${name}, last used ${dayWords(s.last_used)}`, onclick: () => atSessions(() => endSession(s.id), "It is logged out.") }, "Log out"));
    return row;
  }));
  $("end-others").hidden = all.length < 2;
}

/** Ends sessions, and shows what is left. */
async function atSessions(work, words) {
  const { here, tell } = asking(), pressed = $("sessions").parentElement.querySelectorAll("button");
  $("sessions-error").textContent = $("sessions-done").textContent = "";
  for (const b of pressed) b.disabled = true;
  try { await work(); await showSessions(); tell("sessions-done", words); }
  catch (e) { tell("sessions-error", problem(e)); }
  finally {
    for (const b of pressed) b.disabled = false;
    if (here()) refocus($("sessions").querySelector("button") ?? partOf("sessions").querySelector("summary"));
  }
}
$("end-others").onclick = () => atSessions(endOtherSessions, "You are logged out everywhere else.");

/** Asks one last time. `proved` is for someone without a password, who has just come back from Google. */
function askToDelete(proved) {
  const byLink = proved && mails;
  $("delete-start").hidden = true;
  $("delete").hidden = false;
  $("delete-error").textContent = $("delete-done").textContent = "";
  $("delete-now").textContent = byLink ? "Send me the link" : "Delete it for good";
  $("delete-proved").textContent = byLink ? "Google confirmed that it’s you. For the last step we send a link to your email address. Your account stays until you open it."
    : "Google confirmed that it’s you. This is the last step, and it can’t be undone.";
  $("delete-secret").hidden = $("delete-password").disabled = proved;
  $("delete-proved").hidden = !proved;
  $("delete-cancel").scrollIntoView({ block: "nearest" });
  (proved ? $("delete-cancel") : $("delete-password")).focus();
}
function keepAccount() {
  $("delete").reset();
  $("delete").hidden = true;
  $("delete-start").hidden = false;
  $("delete-error").textContent = "";
}
$("delete-cancel").onclick = () => { keepAccount(); $("delete-start").focus(); };
$("delete-start").onclick = async () => {
  if (!$("password-form").hidden) return askToDelete(false);
  const { here, tell } = asking();
  $("delete-start").disabled = true;
  $("delete-error").textContent = $("delete-done").textContent = "";
  try { const way = await wayToProve("google"); if (here()) { begun("delete"); location.assign(way); } } catch (e) { tell("delete-error", problem(e)); } finally { $("delete-start").disabled = false; }
};
$("delete").onsubmit = async (e) => {
  e.preventDefault();
  const leaving = chat, proved = $("delete-password").disabled, { here, tell } = asking();
  $("delete-now").disabled = true;
  $("delete-error").textContent = "";
  try {
    const email = await deleteAccount(leaving.me, proved ? null : $("delete-password").value);
    if (!email) return await deleted(leaving);
    if (here()) keepAccount();
    tell("delete-done", `We sent a link to ${email}. Open it within 30 minutes to delete your account. No email? Check the spam folder.`);
  } catch (e) {
    if (e.code === "bad_visit") { $("delete").hidden = true; $("delete-start").hidden = false; }
    tell("delete-error", e.code === "wrong_login" ? "That isn’t your current password." : e.code === "bad_visit" ? "That took too long. Begin again." : problem(e));
  } finally { $("delete-now").disabled = false; }
};

/** Another device, or a link in an email, changed a way into the account. */
export function changedElsewhere(what) {
  if (what === "email" || what === "login") showWays();
  if (what === "login") notify("Google was connected to your account. If that wasn’t you, change your password now, and then disconnect Google under “Your account”.", 30_000);
  // Whoever has just confirmed it in this tab knows.
  if (what === "email" && !$("link").open) notify("The email address of your account was changed. If that wasn’t you, change your password now.", 30_000);
  if (what === "recovery") notify("Your account has a new recovery key. If you didn’t make it, change your password now.", 30_000);
}

$("logout").onclick = async () => {
  $("self").focus();
  shut();
  const waiting = chat.outbox.size;
  if (waiting && !confirm("Some messages haven’t been sent yet. Log out and lose them?")) return;
  const leaving = chat;
  const status = await fetch("/logout", { method: "POST" }).then((r) => r.status, () => 0);
  // The server also closes our connection, which may have ended the session here before the answer came.
  const ended = chat !== leaving;
  if (!ended && status !== 204) return notify("Couldn’t log out. Try again.");
  leaving.forget();
  await forget().catch(() => {});
  if (!ended) loggedOut();
};
