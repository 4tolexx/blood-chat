// The page starts here: who is logged in, how people get in, and what the address says.
// Text from people only ever goes in through `textContent`.
import { Chat, waitingHere } from "/chat.js";
import { forget, prepare } from "/keys.js";
import { hide, show as turnTo } from "/front.js";
import { el, say } from "/look.js";
import { MIN_PASSWORD, lengthOf, prepareList, problemWith } from "/passwords.js";
import { showRecoveryKey } from "/recovery-key.js";
import * as settings from "/settings.js";
import * as talk from "/talk.js";
import { CLOSED, PROBLEMS, WORDS, problem } from "/words.js";
import { Refused, addresses, arrive, askForLink, changeEmail, checkReset, confirmAgain, confirmEmail, deleteByLink, logIn, offers, openDevice, recover, reset, signUp, signUpFrom, wayTo } from "/account.js";

const $ = (id) => document.getElementById(id);

let chat = null;
/** What the form at the door does: "login", "register", "recover", "mail", which asks for a link, or "join", for
    someone new who came from Google. */
let doing = "login";
/** Whether this server sends email. Then everyone needs an address. Without it, the page doesn't mention any. */
let mails = false;
/** The other services to log in with that this server offers. */
let logins = [];
/** Whether new people can sign up here. */
let signups = true;
/** What Google said about someone new: their address, and whether it needs no link. */
let comer = null;
/** Who is logged in but has to confirm an email address before anything else. */
let confirming = null;

// Accounts.

/** The address of the form. No username has a hyphen, so it can't be a conversation. */
const FORM = "#log-in";

/** Shows the form to log in with. Whoever only visits doesn't load what it needs. */
async function openForm() {
  // So that nobody waits for it after typing a password. If it fails now, it is tried again then.
  prepare().catch(() => {});
  prepareList().catch(() => {});
  await turnTo("form");
  if (!$("link").open && !confirming) $("username").focus();
}

/** While nobody is logged in, the address says what to show: the front page, or with anything after its # the form. */
function followAddress() {
  if (chat) talk.openFromAddress();
  else if (!confirming) location.hash ? openForm() : turnTo("front");
}
$("login-open").onclick = () => {
  // Someone new from Google may have wanted to look around first.
  if (doing !== "login" && doing !== "join") setDoing("login");
  if (location.hash !== FORM) history.pushState(null, "", FORM);
  followAddress();
};
$("home").onclick = () => {
  if (location.hash) history.pushState(null, "", location.pathname);
  followAddress();
};

const loggedOut = (name, unsent) => `You were logged out before ${unsent === 1 ? "a message was" : `${unsent} messages were`} sent. Log in as ${name} in this tab to send ${unsent === 1 ? "it" : "them"}.`;

/** `unsent` counts the messages that a session ended too early for. */
function showDoor(unsent = 0) {
  const name = chat?.me ?? confirming;
  chat?.stop();
  chat = confirming = null;
  talk.end();
  settings.end();
  history.replaceState(null, "", location.pathname + FORM);
  $("recovery").close();
  $("app").hidden = true;
  $("door").classList.remove("confirming");
  $("home").disabled = false;
  $("inbox").reset();
  $("inbox-text").textContent = "";
  if (name) {
    // Whoever was just logged in has an account.
    $("account").reset();
    setDoing("login");
  }
  $("account-error").textContent = unsent ? loggedOut(name, unsent) : "";
  openForm();
}

function enter(user) {
  // A password that was reset here leaves the chat from before.
  chat?.stop();
  $("password").value = $("recovery-key").value = $("email").value = "";
  $("account-error").textContent = $("account-done").textContent = "";
  // With a link, someone else can come in where a person is still logged in.
  if ((chat?.me ?? confirming ?? user.username) !== user.username) { talk.end(); settings.end(); }
  if (user.must_confirm) return askToConfirm(user.username);
  confirming = null;
  $("inbox").reset();
  if (location.hash === FORM) history.replaceState(null, "", location.pathname);
  hide();
  $("app").hidden = false;
  chat = new Chat(user.username, { changed: talk.drawSoon, ended: showDoor, unconfirmed: () => askToConfirm(user.username), unchanged: talk.unchanged, account: settings.changedElsewhere });
  talk.begin(chat);
  settings.begin(chat, { mails, logins }, { loggedOut: showDoor, deleted: leaveForGood });
}

/** The account of `leaving` is gone, and nothing of it stays in this browser. */
async function leaveForGood(leaving) {
  leaving.forget();
  await forget().catch(() => {});
  // The server also closes our connection, which may have brought us to the door already.
  if (chat === leaving) showDoor();
  $("account-error").textContent = "";
  $("account").reset();
  $("account-done").textContent = "Your account is deleted.";
}

// Confirming the address, without which nobody can chat.

function askToConfirm(name) {
  confirming = name;
  chat = null;
  talk.pause();
  settings.end();
  $("app").hidden = true;
  $("door").classList.add("confirming");
  // The front page is for visitors.
  $("home").disabled = true;
  turnTo("form");
  $("inbox-error").textContent = $("inbox-done").textContent = "";
  showAsked().then(() => { if (confirming && !$("link").open) $("inbox-title").focus(); });
}

/** Says where the link went. An account from before addresses were needed has none, and is asked for one. */
async function showAsked() {
  const who = confirming, ways = await addresses(), asked = ways?.asked;
  if (who !== confirming) return;
  $("inbox-secret").hidden = $("inbox-password").disabled = ways?.password === false;
  const none = asked === "";
  $("inbox-title").textContent = none ? "Add your email address" : "Check your inbox";
  $("inbox-text").textContent = none ? "Every account needs one now, so that you can get back in if you forget your password. We send a link there to confirm it. Nobody else sees your address."
    : `We sent an email to ${asked ?? "you"}. Open the link in it to confirm your address, and you can start. No email? Check the spam folder. An account that stays unconfirmed for 7 days is deleted.`;
  $("inbox-again").hidden = $("inbox-other").hidden = none;
  $("inbox-new").hidden = !none;
}

/** The link can be opened anywhere, such as on a phone, so look whether it was. */
async function lookAgain() {
  const who = confirming;
  if (!who) return;
  const res = await fetch("/me").catch(() => null), user = res?.ok ? await res.json().catch(() => null) : null;
  if (who !== confirming) return;
  if (res?.status === 401 || (user && user.username !== who)) showDoor();
  else if (user && !user.must_confirm) enter(user);
}
setInterval(() => { if (document.visibilityState === "visible") lookAgain(); }, 3000);

/** Does what a button of this form says, with its answer below. */
async function atInbox(work) {
  const buttons = [$("inbox-again"), $("inbox-send"), $("inbox-logout")];
  for (const b of buttons) b.disabled = true;
  $("inbox-error").textContent = $("inbox-done").textContent = "";
  try { $("inbox-done").textContent = (await work()) ?? ""; }
  catch (e) { $("inbox-error").textContent = e.code === "wrong_login" ? "That isn’t your password." : problem(e); }
  finally { for (const b of buttons) b.disabled = false; }
}

$("inbox-again").onclick = () => atInbox(async () => { await confirmAgain(); return "Another link is on its way. The one before still works, too."; });
$("inbox-other").onclick = () => { $("inbox-new").hidden = false; $("inbox-again").hidden = $("inbox-other").hidden = true; $("inbox-email").focus(); };
$("inbox").onsubmit = (e) => {
  e.preventDefault();
  atInbox(async () => {
    const email = $("inbox-email").value.trim();
    await changeEmail(confirming, $("inbox-password").disabled ? null : $("inbox-password").value, email);
    $("inbox").reset();
    await showAsked();
    return `We sent a link to ${email}.`;
  });
};
$("inbox-logout").onclick = () => atInbox(async () => {
  const status = await fetch("/logout", { method: "POST" }).then((r) => r.status, () => 0);
  if (status !== 204) throw new Refused("offline");
  await forget().catch(() => {});
  showDoor();
});

/** Says under a field for a new password what is still missing, while it is typed. Any character will do. */
const hints = [["password", "password-hint", () => $("username").value], ["new-password", "new-hint", () => chat?.me], ["link-password", "link-hint", () => $("link-name").value]].map(([id, hint, whose]) => {
  const draw = () => {
    const password = $(id).value, n = lengthOf(password), why = problemWith(password, whose()), left = MIN_PASSWORD - n;
    $(hint).textContent = !n ? `At least ${MIN_PASSWORD} characters, and any will do. ${WORDS}`
      : why === "short_password" ? `${left} more ${left === 1 ? "character" : "characters"}.`
      : why ? "Too easy to guess. Choose another."
      : "Long enough.";
    $(hint).classList.toggle("good", n > 0 && !why);
  };
  $(id).addEventListener("input", draw);
  // The fields are empty only after this event.
  $(id).form.addEventListener("reset", () => setTimeout(draw));
  return draw;
});
const drawHints = () => { for (const draw of hints) draw(); };
$("username").addEventListener("input", drawHints);

const asksAddress = () => mails && (doing === "register" || (doing === "join" && !comer.confirmed));

/** Lets people see the password they type. It is covered again when the form is sent or cleared. */
for (const input of document.querySelectorAll("input[type=password]")) {
  const label = input.labels[0], show = el("button", { type: "button", className: "show", id: `${input.id}-show` });
  const word = el("span", { className: "sr" });
  const set = (shown) => { input.type = shown ? "text" : "password"; word.textContent = shown ? "Hide" : "Show"; show.classList.toggle("seen", shown); };
  show.append(word, $("eye").content.cloneNode(true));
  // A browser may send what is in a text field to a service that checks its spelling.
  input.spellcheck = false;
  input.autocapitalize = "none";
  label.id ||= `${input.id}-label`;
  show.setAttribute("aria-labelledby", `${show.id} ${label.id}`);
  // The keyboard of a phone stays open.
  show.onmousedown = (e) => e.preventDefault();
  show.onclick = () => set(input.type === "password");
  for (const event of ["submit", "reset"]) input.form.addEventListener(event, () => set(false));
  const box = el("span", { className: "secret" });
  input.before(box);
  box.append(input, show);
  set(false);
}

function setDoing(what) {
  doing = what;
  const login = what === "login", recovering = what === "recover", mail = what === "mail", join = what === "join";
  if (!join) comer = null;
  $("entry-title").textContent = { login: "Welcome back", register: "Create your account", recover: "Get back into your account", mail: "Get back into your account", join: "Choose your username" }[what];
  $("enter").textContent = { login: "Log in", register: "Create account", recover: "Set new password", mail: "Send me a link", join: "Create account" }[what];
  $("question").textContent = { login: signups ? "New here?" : `New here? ${CLOSED}`, register: "Already have an account?", recover: "Remembered it?", mail: "Remembered it?", join: "Changed your mind?" }[what];
  $("switch").textContent = login ? "Create an account" : "Log in";
  $("switch").hidden = login && !signups;
  // A recovery key needs the username, because it can't tell whose it is.
  $("username-label").textContent = mails && (login || mail) ? "Username or email" : "Username";
  $("username").maxLength = mails && (login || mail) ? 254 : 32;
  $("password-label").textContent = recovering ? "New password" : "Password";
  $("password").autocomplete = login ? "current-password" : "new-password";
  $("password-label").hidden = $("password").parentElement.hidden = mail || join;
  $("password").required = !mail && !join;
  $("hint").textContent = mail ? "If this account has a confirmed email address, we send a link there. It works once and for 30 minutes."
    : join ? `${comer.confirmed ? `Google says you are ${comer.email}. ` : ""}Choose a username of 3 to 32 letters, digits or underscores. It is the name others see. You log in with Google, and can add a password later.`
    : "3 to 32 letters, digits or underscores. It is the name others see.";
  $("hint").hidden = login || recovering;
  $("password-hint").hidden = login || mail || join;
  drawHints();
  for (const e of document.querySelectorAll(".recovering")) e.hidden = !recovering;
  for (const e of document.querySelectorAll(".joining")) e.hidden = !asksAddress();
  $("recovery-key").required = recovering;
  $("email").required = asksAddress();
  $("or").hidden = $("google").hidden = !logins.includes("google") || !(login || what === "register");
  $("forgot-way").hidden = !login;
  $("mail-way").hidden = !recovering || !mails;
  $("key-way").hidden = !mail;
  $("locked-way").hidden = true;
  $("account-error").textContent = $("account-done").textContent = "";
}

$("switch").onclick = () => { setDoing(doing === "login" ? "register" : "login"); $("username").focus(); };
// A link is what people expect. The key is for whoever has no email here, or can't read it.
$("forgot").onclick = () => { setDoing(mails ? "mail" : "recover"); $("password").value = ""; $("username").focus(); };
$("by-key").onclick = () => { setDoing("recover"); $("username").focus(); };
$("by-mail").onclick = () => { setDoing("mail"); $("username").focus(); };
$("locked").onclick = () => sendLink("device");

$("account").onsubmit = async (e) => {
  e.preventDefault();
  if (doing === "mail") return sendLink("forgot");
  // Taken now, because the form can be changed while we wait.
  const name = $("username").value, password = $("password").value, email = asksAddress() ? $("email").value.trim() : "";
  $("enter").disabled = true;
  $("account-error").textContent = $("account-done").textContent = "";
  $("locked-way").hidden = true;
  try {
    const user = doing === "login" ? await logIn(name, password)
      : doing === "register" ? await signUp(name, password, email, showRecoveryKey)
      : doing === "join" ? await signUpFrom(name, email, showRecoveryKey)
      : await recover(name, $("recovery-key").value, password, showRecoveryKey);
    if (user) enter(user);
  } catch (e) {
    // Google's answer is kept for ten minutes only.
    if (e.code === "bad_visit") setDoing("login");
    $("account-error").textContent = problem(e);
    // Others may have used up the tries for this name.
    $("locked-way").hidden = !(mails && doing === "login" && e.code === "too_many_attempts");
  } finally {
    $("enter").disabled = false;
  }
};

// Google.

$("google").onclick = async () => {
  $("google").disabled = true;
  $("account-error").textContent = $("account-done").textContent = "";
  try { location.assign(await wayTo("google")); } catch (e) { $("account-error").textContent = problem(e); } finally { $("google").disabled = false; }
};

/** Someone is back from Google. */
async function comeBack() {
  // Whoever connects it to their account is logged in, and began under "Your account".
  const here = chat;
  if (here) settings.reopen();
  else { $("enter").disabled = $("google").disabled = true; $("account-done").textContent = "Asking Google who you are…"; }
  try {
    const answer = await arrive();
    if (answer.username) { $("settings").close(); return enter(answer); }
    if (answer.stage === "proved" || answer.stage === "connected") return await settings.back(answer.stage);
    comer = answer;
    setDoing("join");
    $("account").reset();
    $("email").value = comer.email;
    $("username").focus();
  } catch (e) {
    if (here) settings.failed(problem(e));
    else { $("account-done").textContent = ""; say("account-error", problem(e)); }
  } finally { $("enter").disabled = $("google").disabled = false; }
}

/** Asks for a link to the account named in the form. Nobody learns here whether there is one. */
async function sendLink(what) {
  $("enter").disabled = $("locked").disabled = true;
  $("account-error").textContent = $("account-done").textContent = "";
  try {
    await askForLink(what, $("username").value);
    $("locked-way").hidden = true;
    $("account-done").textContent = what === "device"
      ? "If this account has a confirmed email address, a link is on its way. Open it in this browser, then log in with your password."
      : "If this account has a confirmed email address, a link is on its way. No email? Check the spam folder, and the name above.";
  } catch (e) {
    $("account-error").textContent = problem(e);
  } finally {
    $("enter").disabled = $("locked").disabled = false;
  }
}

// Links from emails. What stands after the # never reaches a server or its log.

/** The link in the address, if it is one. It is taken out of there at once, so that it doesn't stay on the screen or in the history. */
function takeLink() {
  const found = /^#(confirm|reset|device|delete|visit)=(.*)$/.exec(location.hash);
  if (!found) return null;
  history.replaceState(null, "", talk.current() ? `#${talk.current()}` : location.pathname + (chat || confirming ? "" : FORM));
  return { what: found[1], token: found[2] };
}

/** Shows what a link will do, and does it once the person says so: mail scanners open links, too. */
async function follow({ what, token }) {
  if (what === "visit") return comeBack();
  const show = (title, words, button) => {
    $("link-title").textContent = title;
    $("link-text").textContent = words;
    $("link-go").textContent = button ?? "";
    $("link-go").hidden = !button;
  };
  const done = (title, words) => { $("link-new").hidden = true; show(title, words); $("link-close").focus(); };
  const resetting = what === "reset";
  let act;
  $("follow").reset();
  $("link-error").textContent = "";
  $("link-new").hidden = true;
  $("link-password").required = resetting;
  if (what === "confirm") {
    show("Confirm your email address", "You can then log in with it, and set a new password if you forget yours.", "Confirm my address");
    act = async () => {
      const username = await confirmEmail(token);
      done("Your address is confirmed", `It belongs to the account ${username} now.${chat || confirming ? "" : " Go back to where you signed up, or log in here."}`);
      lookAgain();
    };
  } else if (what === "device") {
    show("Log in here again", "This browser gets tries of its own at your password, whatever others do. You still need the password.", "Let me try here");
    act = async () => {
      const username = await openDevice(token);
      $("link").close();
      if (chat) return talk.notify(`You can log in as ${username} in this browser now.`);
      setDoing("login");
      $("username").value = username;
      $("account-done").textContent = "You can try your password now.";
      $("password").focus();
    };
  } else if (what === "delete") {
    show("Delete your account", "The email says which account this is. It is deleted for good, and that can’t be undone.", "Delete it for good");
    act = async () => {
      const here = chat, username = await deleteByLink(token);
      if (here?.me !== username) return done("The account is deleted", `Nobody can log in as ${username} any more.`);
      $("link").close();
      await leaveForGood(here);
    };
  } else {
    show("Set a new password", "Checking the link…");
    act = async () => {
      const user = await reset(token, $("link-password").value, showRecoveryKey);
      if (!user) return;
      $("link").close();
      enter(user);
    };
  }
  $("follow").onsubmit = async (e) => {
    e.preventDefault();
    $("link-go").disabled = true;
    $("link-error").textContent = "";
    try { await act(); } catch (e) { $("link-error").textContent = problem(e); } finally { $("link-go").disabled = false; }
  };
  if (!$("link").open) $("link").showModal();
  if (!resetting) return;
  try {
    // Only looks. The link still works afterwards.
    $("link-name").value = (await checkReset(token)).username;
    show("Set a new password", "", "Set new password");
    $("link-new").hidden = false;
    $("link-password").focus();
  } catch (e) {
    show("Set a new password", "");
    $("link-error").textContent = problem(e);
  }
}
$("link-close").onclick = () => $("link").close();
$("link").onclose = () => $("follow").reset();

addEventListener("hashchange", () => {
  settings.close();
  const link = takeLink();
  // A link stays in front of the form, also after Back.
  if ($("link").open && !chat && !location.hash) history.replaceState(null, "", FORM);
  if (!link || !chat) followAddress();
  if (link) follow(link);
});
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") lookAgain(); });

// Before anything else reads the address or changes it.
const link = takeLink();
const [session, offered] = await Promise.all([fetch("/me").catch(() => null), offers()]);
mails = offered.email;
logins = offered.logins;
signups = offered.signups;
$("not-open").hidden = signups;
setDoing("login");
if (session?.ok) enter(await session.json());
else {
  // The front page is for visitors, not for someone who has an account here and only can't get in now.
  const waiting = waitingHere(), silent = session?.status !== 401;
  if ((waiting || silent) && !location.hash) history.replaceState(null, "", FORM);
  followAddress();
  $("account-error").textContent = waiting ? loggedOut(waiting.name, waiting.count) : silent ? PROBLEMS.offline : "";
}
if (link) follow(link);
