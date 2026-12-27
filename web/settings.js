// The window about the person's own account.
import { addresses, askForLink, changeEmail, changePassword, changeRecovery, deleteAccount, disconnect, endOtherSessions, endSession, Refused, sessions, wayTo, wayToProve } from "/account.js";
import { forget } from "/keys.js";
import { dayOf, el, longDate, say } from "/look.js";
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
  showWays();
}

/** Leaves nothing of the account in the page. */
export function end() {
  chat = null;
  $("settings").close();
  $("email-now").textContent = "";
  $("sessions").replaceChildren();
}

$("settings-open").onclick = () => { $("settings").showModal(); $("settings").scrollTop = 0; showWays(); showSessions(); };
$("settings-close").onclick = () => $("settings").close();
$("settings").onclose = () => {
  $("change").reset();
  keepAccount();
  for (const id of ["settings-error", "settings-done", "sessions-error", "sessions-done"]) $(id).textContent = "";
};

$("change").onsubmit = async (e) => {
  e.preventDefault();
  const buttons = [$("change-password"), $("change-recovery"), $("change-email"), $("change-google")];
  const old = $("old-password").value, email = $("new-email").value.trim();
  $("settings-error").textContent = $("settings-done").textContent = "";
  for (const b of buttons) b.disabled = true;
  try {
    let done;
    if (e.submitter === $("change-recovery")) {
      done = (await changeRecovery(chat.me, old, showRecoveryKey)) && "Your new recovery key works from now on.";
    } else if (e.submitter === $("change-email")) {
      if (!email) throw new Refused("bad_email");
      await changeEmail(chat.me, old, email);
      done = `We sent a link to ${email}. It replaces your address once you open it.`;
    } else if (e.submitter === $("change-google")) {
      if (!connected) return location.assign(await wayTo("google", chat.me, old));
      await disconnect(chat.me, old, "google");
      await showWays();
      done = "Google is disconnected. You are logged out everywhere else.";
    } else {
      await changePassword(chat.me, old, $("new-password").value);
      done = "Your password is changed. You are logged out everywhere else.";
    }
    if (done) { $("change").reset(); $("settings-done").textContent = done; }
  } catch (e) {
    $("settings-error").textContent = e.code === "wrong_login" ? "That isn’t your current password." : problem(e);
  } finally {
    for (const b of buttons) b.disabled = false;
    // On a small screen it can be below what is seen.
    for (const id of ["settings-error", "settings-done"]) if ($(id).textContent) $(id).scrollIntoView({ block: "nearest" });
  }
};

$("ask-password").onclick = async () => {
  $("settings-error").textContent = $("settings-done").textContent = "";
  try { await askForLink("forgot", chat.me); $("settings-done").textContent = "A link is on its way to your email address. Open it in this browser."; }
  catch (e) { $("settings-error").textContent = problem(e); }
};

/** Whether Google can log in to this account. */
let connected = false;
/** Shows the ways into the account under "Account": the confirmed address, and Google. */
async function showWays() {
  const here = chat, ways = await addresses(), email = ways?.email;
  if (!ways || here !== chat) return;
  connected = ways.logins.includes("google");
  $("no-password").hidden = ways.password;
  $("ask-password").hidden = !mails || !email;
  $("with-password").hidden = !ways.password;
  $("google-part").hidden = !logins.includes("google");
  $("google-now").textContent = connected ? "You can log in with Google. Disconnecting it needs your current password, and logs you out everywhere else." : "Connect Google to log in without typing your password. This needs your current password once.";
  $("change-google").textContent = connected ? "Disconnect Google" : "Connect Google";
  $("email-part").hidden = !mails || !email;
  if (!mails || !email) return;
  $("email-now").textContent = `Your email address is ${email}. You can log in with it, and set a new password if you forget yours.`;
}

/** Goes on after a visit to Google, which either proved who is there or connected it. */
export async function back(stage) {
  await showWays();
  if (stage === "proved") askToDelete(true);
  else say("settings-done", "Google is connected. You can log in with it from now on.");
}

/** When a session was used. The server notes that once an hour, so the time of day would promise too much. */
const dayWords = (at) => (dayOf(at) === dayOf(Date.now()) ? "today" : dayOf(at) === dayOf(Date.now() - 86_400_000) ? "yesterday" : longDate.format(at));

/** Lists where the account is logged in. */
async function showSessions() {
  const here = chat, all = await sessions();
  if (here !== chat) return;
  if (!all) { $("sessions-error").textContent = PROBLEMS.offline; return; }
  $("sessions").replaceChildren(...all.map((s) => {
    const name = s.browser || "A browser we don’t know";
    const about = [s.current ? "This browser" : `Last used ${dayWords(s.last_used)}`, s.address && `from ${s.address}`, `logged in ${dayWords(s.first_used)}`].filter(Boolean).join(", ");
    const row = el("li", {}, el("strong", {}, name), el("span", { className: "about" }, about));
    if (!s.current) row.append(el("button", { type: "button", className: "plain", ariaLabel: `Log out ${name}, last used ${dayWords(s.last_used)}`, onclick: () => atSessions(() => endSession(s.id), "It is logged out.") }, "Log out"));
    return row;
  }));
  $("end-others").hidden = all.length < 2;
}

/** Ends sessions, and shows what is left. */
async function atSessions(work, words) {
  const buttons = $("sessions").parentElement.querySelectorAll("button");
  $("sessions-error").textContent = $("sessions-done").textContent = "";
  for (const b of buttons) b.disabled = true;
  try { await work(); await showSessions(); $("sessions-done").textContent = words; }
  catch (e) { $("sessions-error").textContent = problem(e); }
  finally { for (const b of buttons) b.disabled = false; }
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
  if (!$("with-password").hidden) return askToDelete(false);
  $("delete-start").disabled = true;
  $("delete-error").textContent = $("delete-done").textContent = "";
  try { location.assign(await wayToProve("google")); } catch (e) { $("delete-error").textContent = problem(e); } finally { $("delete-start").disabled = false; }
};
$("delete").onsubmit = async (e) => {
  e.preventDefault();
  const leaving = chat, proved = $("delete-password").disabled;
  $("delete-now").disabled = true;
  $("delete-error").textContent = "";
  try {
    const email = await deleteAccount(leaving.me, proved ? null : $("delete-password").value);
    if (!email) return await deleted(leaving);
    keepAccount();
    $("delete-done").textContent = `We sent a link to ${email}. Open it within 30 minutes to delete your account. No email? Check the spam folder.`;
    $("delete-done").scrollIntoView({ block: "nearest" });
  } catch (e) {
    $("delete-error").textContent = e.code === "wrong_login" ? "That isn’t your current password." : e.code === "bad_visit" ? "That took too long. Begin again." : problem(e);
    if (e.code === "bad_visit") { $("delete").hidden = true; $("delete-start").hidden = false; }
    $("delete-error").scrollIntoView({ block: "nearest" });
  } finally { $("delete-now").disabled = false; }
};

/** Another device, or a link in an email, changed a way into the account. */
export function changedElsewhere(what) {
  if (what === "email" || what === "login") showWays();
  if (what === "login") notify("Google was connected to your account. If that wasn’t you, change your password now, and then disconnect Google under “Account”.", 30_000);
  // Whoever has just confirmed it in this tab knows.
  if (what === "email" && !$("link").open) notify("The email address of your account was changed. If that wasn’t you, change your password now.", 30_000);
  if (what === "recovery") notify("Your account has a new recovery key. If you didn’t make it, change your password now.", 30_000);
}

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
  if (!ended) loggedOut();
};
