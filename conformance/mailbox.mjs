// Stands in for an email service: speaks enough SMTP to take what the server sends, and keeps it.
// The tests use it instead of a real one. Needs Node 22 and no packages.
import net from "node:net";

export class Mailbox {
  /** Every email taken, as { to, from, login, text }. */
  mails = [];
  /** How many clients have connected. */
  visits = 0;
  #open = 0;
  #held = false;
  #waiting = [];
  #listeners = [];

  /** Listens on `port` of this machine, or on a free one for 0. */
  static async open(port = 0) {
    const box = new Mailbox();
    box.server = net.createServer((s) => box.#serve(s));
    await new Promise((ok, no) => box.server.once("error", no).listen(port, "127.0.0.1", ok));
    box.port = box.server.address().port;
    return box;
  }

  /** From now on it takes connections and says nothing, like a service that is stuck. */
  hold() { this.#held = true; }
  /** Goes on where it stopped. */
  release() { this.#held = false; for (const go of this.#waiting.splice(0)) go(); }

  /** Once nobody is connected. */
  async idle() { while (this.#open) await new Promise((r) => setTimeout(r, 5)); }

  close() { this.server.close(); }

  /** The first email to `to` whose subject has `subject` in it, once it is here. It is given out once. */
  async next(to, subject, ms = 8000) {
    const stop = Date.now() + ms;
    for (;;) {
      const i = this.mails.findIndex((m) => !m.taken && m.to === to && m.subject.includes(subject));
      if (i >= 0) { this.mails[i].taken = true; return this.mails[i]; }
      const left = stop - Date.now();
      if (left <= 0) throw new Error(`no email "${subject}" to ${to}. There: ${this.mails.map((m) => `${m.to} "${m.subject}"${m.taken ? " (taken)" : ""}`).join(", ") || "nothing"}`);
      let t;
      await new Promise((r) => { this.#listeners.push(r); t = setTimeout(r, left); });
      clearTimeout(t);
    }
  }

  #serve(socket) {
    this.visits++; this.#open++;
    socket.on("close", () => this.#open--);
    let rest = "", login = null, from = "", to = "", data = null, chain = Promise.resolve();
    socket.on("error", () => {});
    const say = (line) => { chain = chain.then(async () => {
      if (this.#held) await new Promise((r) => this.#waiting.push(r));
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    }); };
    say("220 stand-in");
    socket.on("data", (d) => {
      rest += d;
      for (let end; (end = rest.indexOf("\r\n")) >= 0;) {
        const line = rest.slice(0, end);
        rest = rest.slice(end + 2);
        if (data) {
          if (line !== ".") { data.push(line.startsWith(".") ? line.slice(1) : line); continue; }
          const text = data.join("\n");
          this.mails.push({ from, to, login, text, subject: /^Subject: (.*)$/m.exec(text)?.[1] ?? "" });
          data = null;
          say("250 2.0.0 taken");
          for (const l of this.#listeners.splice(0)) l();
          continue;
        }
        const [verb] = line.split(" ");
        if (verb === "EHLO") say("250-stand-in\r\n250 AUTH PLAIN");
        else if (verb === "AUTH") { login = Buffer.from(line.split(" ")[2], "base64").toString().split("\0").slice(1); say("235 2.7.0 welcome"); }
        else if (verb === "MAIL") { from = /<(.*)>/.exec(line)[1]; say("250 2.1.0 ok"); }
        else if (verb === "RCPT") { to = /<(.*)>/.exec(line)[1]; say(to.startsWith("nobody") ? "550 5.1.1 no such address" : "250 2.1.5 ok"); }
        else if (verb === "DATA") { data = []; say("354 go on"); }
        else if (verb === "QUIT") { say("221 2.0.0 bye"); chain = chain.then(() => socket.end()); }
        else say("502 5.5.1 not here");
      }
    });
  }
}

/** The token of the link in an email, which has to be of this kind. */
export function linkOf(mail, kind) {
  const found = [...mail.text.matchAll(/(\S+)\/#(\w+)=([0-9a-f]{64})\b/g)];
  if (found.length !== 1 || found[0][2] !== kind) throw new Error(`not one "${kind}" link in: ${mail.text}`);
  return found[0][3];
}
