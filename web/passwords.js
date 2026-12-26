// What a new password has to be: long enough, and not one of those that everybody tries first.
// PROTOCOL.md describes it under "Keys". The server never sees a password, so only its clients can look.

export const MIN_PASSWORD = 8;

let common = null, loading;
/** Fetches the list of common passwords, once. Call it early, so nobody waits for it. */
export function prepareList(url = "/common-passwords.txt") {
  loading ??= fetch(url).then((r) => { if (!r.ok) throw new Error(`the list: ${r.status}`); return r.text(); })
    .then((t) => { common = new Set(t.split("\n").filter(Boolean)); });
  loading.catch(() => { loading = null; });
  return loading;
}

export const lengthOf = (password) => [...password].length;

const LOOKALIKES = { "@": "a", 4: "a", 3: "e", 1: "i", "!": "i", 0: "o", $: "s", 5: "s", 7: "t" };
/** A password and what is left of it without the digits and signs that people add, and with letters for lookalikes. */
function readings(text) {
  const whole = text.normalize("NFKC").toLowerCase().replace(/\s/g, "");
  const core = whole.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "");
  const plain = (s) => s.replace(/[@431!0$57]/g, (c) => LOOKALIKES[c]);
  return [whole, core, plain(core), plain(whole)].filter(Boolean);
}

/** Why this can't be the password of `username`: "short_password", "common_password", or "" when it can.
    Until the list is here, only the length counts. */
export function problemWith(password, username = "") {
  if (lengthOf(password) < MIN_PASSWORD) return "short_password";
  const all = readings(password), name = username.trim().toLowerCase();
  const own = name ? readings(name) : [];
  // Such as "aaaaaaaa" and "abababab".
  if (new Set(all[0]).size < 4) return "common_password";
  return all.some((r) => common?.has(r) || own.includes(r)) ? "common_password" : "";
}
