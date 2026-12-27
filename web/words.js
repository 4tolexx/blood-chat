// What the page tells people when something went wrong.
import { Refused } from "/account.js";
import { BadServer } from "/keys.js";
import { MIN_PASSWORD } from "/passwords.js";

export const CLOSED = "Blood chat isn’t open to new people yet.";
export const WORDS = "A few unrelated words are easy to remember.";
export const PROBLEMS = {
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
  address_in_use: "You already have an account with this email address. Log in with your password first. Then you can connect Google under “Your account”.",
  connected_already: "That Google account already belongs to another account here, or yours has another one.",
  too_many_emails: "You have asked for too many links. Try again in an hour.",
  bad_link: "This link no longer works. Links work once and for 30 minutes, so ask for a new one.",
  signups_closed: CLOSED,
  no_email: "This server doesn’t send email.",
  offline: "Can’t reach the server. Check your connection and try again.",
};

/** What to tell the person about an error, whatever it was. */
export function problem(e) {
  if (e instanceof BadServer) return "The server’s answer doesn’t fit your account, so we stopped to keep your keys safe. Nothing was changed. Try again later.";
  if (e instanceof Refused) return PROBLEMS[e.code] ?? "Something went wrong on the server. Try again.";
  console.error(e);
  return "Something went wrong in this page. Reload it and try again.";
}
