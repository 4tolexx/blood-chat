// The page: draws what `Chat` knows and passes on what the person does.
// Text from people only ever goes in through `textContent`.
import { Chat, waitingHere } from "/chat.js";
import { BadServer, forget, prepare, tidy } from "/keys.js";
import { hide, show as turnTo } from "/front.js";
import { MIN_PASSWORD, lengthOf, prepareList, problemWith } from "/passwords.js";
import { Refused, addresses, arrive, askForLink, changeEmail, changePassword, changeRecovery, checkReset, confirmAgain, confirmEmail, deleteAccount, deleteByLink, disconnect, endOtherSessions, endSession, isPerson, logIn, offers, openDevice, recover, reset, sessions, signUp, signUpFrom, wayTo, wayToProve } from "/account.js";

const $ = (id) => document.getElementById(id);
const MAX_BODY = 4096;
const SHOWN = 200;
/** Messages closer together than this, from one person, are drawn as one run. */
const RUN_MS = 5 * 60_000;

let chat = null;
let open = null;
let shown = SHOWN;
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
/** Something to tell the person for a few seconds. */
let notice = "";
const drafts = new Map();
/** Names that the server says someone has. */
const found = new Set();

const CLOSED = "Blood chat isn’t open to new people yet.";
const WORDS = "A few unrelated words are easy to remember.";
const PROBLEMS = {
  wrong_login: "That username and password don’t match.",
  username_taken: "That username is taken. Choose another.",
  bad_username: "Use 3 to 32 letters, digits or underscores for the username.",
  short_password: `Use at least ${MIN_PASSWORD} characters for the password. ${WORDS}`,
  common_password: `That password is one of the first that others would try. Choose another. ${WORDS}`,
  other_login: "That Google account isn’t the one that logs in here. Nothing was deleted.",
  bad_recovery_key: "A recovery key has 8 groups of 4 letters and digits. Check that you have all of it.",
  wrong_recovery: "That username and recovery key don’t match.",
  too_many_attempts: "Too many attempts. Wait a minute, then try again.",
  email_required: "Enter your email address.",
  bad_email: "That isn’t an email address we can use. Check how it is written.",
  email_taken: "That address already belongs to another account.",
  bad_visit: "That login with Google took too long, or began in another browser. Try again.",
  visit_failed: "Google didn’t confirm who you are. Try again, or log in another way.",
  address_in_use: "You already have an account with this email address. Log in with your password first. Then you can connect Google under “Account”.",
  connected_already: "That Google account already belongs to another account here, or yours has another one.",
  too_many_emails: "You have asked for too many links. Try again in an hour.",
  bad_link: "This link no longer works. Links work once and for 30 minutes, so ask for a new one.",
  signups_closed: CLOSED,
  no_email: "This server doesn’t send email.",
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
  if (chat) openFromAddress();
  else if (!confirming) location.hash ? openForm() : turnTo("front");
}
$("login-open").onclick = () => {
  if (doing !== "login") setDoing("login");
  history.pushState(null, "", FORM);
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
  chat = open = null;
  confirming = null;
  notice = "";
  drafts.clear();
  found.clear();
  $("find").reset();
  $("find-error").textContent = "";
  history.replaceState(null, "", location.pathname + FORM);
  document.title = "Blood chat";
  $("messages").replaceChildren();
  $("talks").replaceChildren();
  $("body").value = $("email-now").textContent = "";
  $("settings").close();
  $("recovery").close();
  $("sessions").replaceChildren();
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
  if (user.must_confirm) return askToConfirm(user.username);
  confirming = null;
  $("inbox").reset();
  if (location.hash === FORM) history.replaceState(null, "", location.pathname);
  hide();
  $("app").hidden = false;
  $("me").textContent = user.username;
  chat = new Chat(user.username, { changed: drawSoon, ended: showDoor, unconfirmed: () => askToConfirm(user.username), account: changedElsewhere });
  openFromAddress();
  showWays();
}

// Confirming the address, without which nobody can chat.

function askToConfirm(name) {
  confirming = name;
  chat = open = null;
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
  // Whoever connects it to their account is logged in, and began under "Account".
  const here = chat;
  const say = (id, words) => { $(id).textContent = words; $(id).scrollIntoView({ block: "nearest" }); };
  if (here) $("settings-open").click();
  else { $("enter").disabled = $("google").disabled = true; $("account-done").textContent = "Asking Google who you are…"; }
  try {
    const answer = await arrive();
    if (answer.username) { $("settings").close(); return enter(answer); }
    if (answer.stage === "proved") { await showWays(); return askToDelete(true); }
    if (answer.stage === "connected") { await showWays(); return say("settings-done", "Google is connected. You can log in with it from now on."); }
    comer = answer;
    setDoing("join");
    $("account").reset();
    $("email").value = comer.email;
    $("username").focus();
  } catch (e) {
    if (here) say("settings-error", problem(e));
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
  history.replaceState(null, "", open ? `#${open}` : location.pathname + (chat || confirming ? "" : FORM));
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
      if (chat) return notify(`You can log in as ${username} in this browser now.`);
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

/** Hands a new recovery key to the person. Answers true once they have shown that they have it, false if they
    give up. It is covered at first, for whoever is looked at while they sign up. */
function showRecoveryKey(key, username) {
  let seen = false;
  const draw = () => {
    $("recovery-text").replaceChildren(...key.split("-").map((group) => el("span", {}, seen ? group : "••••")));
    $("recovery-text").ariaHidden = String(!seen);
    $("recovery-show").textContent = seen ? "Hide the key" : "Show the key";
  };
  draw();
  $("recovery-show").onclick = () => { seen = !seen; draw(); };
  $("save-file").onclick = () => {
    const words = `Blood chat, ${location.origin}\nUsername: ${username}\nRecovery key: ${key}\n\nWhoever has this key can get into the account. Keep it where nobody else looks.\n`;
    const url = URL.createObjectURL(new Blob([words], { type: "text/plain" }));
    el("a", { href: url, download: `blood-chat-recovery-key-${username}.txt` }).click();
    // The browser has taken it by then.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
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
      $("copy").onclick = $("save-file").onclick = $("recovery-show").onclick = null;
      answer(has);
    };
    $("recovery").showModal();
  });
}
$("recovery-cancel").onclick = () => $("recovery").close();

// Your account.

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
$("delete").onsubmit = async (e) => {
  e.preventDefault();
  const leaving = chat, proved = $("delete-password").disabled;
  $("delete-now").disabled = true;
  $("delete-error").textContent = "";
  try {
    const email = await deleteAccount(leaving.me, proved ? null : $("delete-password").value);
    if (!email) return await leaveForGood(leaving);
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
function changedElsewhere(what) {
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
  if (!ended) showDoor();
};

let noticeEnds;
function notify(text, ms = 6000) {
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

function openFromAddress() {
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

addEventListener("hashchange", () => {
  const link = takeLink();
  if (!link || !chat) followAddress();
  if (link) follow(link);
});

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

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" });
const longDate = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long", year: "numeric" });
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
  if (document.visibilityState === "visible") lookAgain();
  if (!chat || document.visibilityState !== "visible") return;
  chat.wake();
  draw();
});
addEventListener("online", () => chat?.wake());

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
