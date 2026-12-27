// The window that hands someone a new recovery key.
import { tidy } from "/keys.js";
import { el } from "/look.js";

const $ = (id) => document.getElementById(id);
/** The words of a button, beside its icon. */
const label = (id) => $(id).querySelector("span");

/** Hands a new recovery key to the person. Answers true once they have shown that they have it, false if they
    give up. It is covered at first, for whoever is looked at while they sign up. */
export function showRecoveryKey(key, username) {
  let seen = false;
  const draw = () => {
    $("recovery-text").replaceChildren(...key.split("-").map((group) => el("span", {}, seen ? group : "••••")));
    $("recovery-text").ariaHidden = String(!seen);
    label("recovery-show").textContent = seen ? "Hide the key" : "Show the key";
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
  label("copy").textContent = "Copy the key";
  $("copy").onclick = () => navigator.clipboard.writeText(key).then(() => { label("copy").textContent = "Copied"; }, () => { label("copy").textContent = "Couldn’t copy. Write it down instead."; });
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
