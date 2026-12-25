// A server that sends email, for the app's tests on Android, with the email service beside it.
//   node android/email-server.mjs DATABASE
// Prints two ports: the server's, and one that answers GET /ADDRESS with the token of the next link sent
// there. It ends when it is told to, and takes the server with it. Needs Node 22 and no packages.
import { spawn } from "node:child_process";
import http from "node:http";
import { join } from "node:path";
import { Mailbox, linkOf } from "../conformance/mailbox.mjs";

const root = join(import.meta.dirname, "..");
const mailbox = await Mailbox.open();
const links = http.createServer(async ({ url }, res) => {
  try { res.end(linkOf(await mailbox.next(decodeURIComponent(url.slice(1)), "Confirm"), "confirm")); }
  catch (e) { res.writeHead(404); res.end(e.message); }
});
await new Promise((ok) => links.listen(0, "127.0.0.1", ok));
const server = spawn(join(root, "blood_chat"), { cwd: root, stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, PORT: 0, DATABASE: process.argv[2], SMTP_PORT: mailbox.port, MAIL_FROM: "chat@example.com" } });
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => { server.kill(); process.exit(0); });
server.once("exit", (code) => process.exit(code ?? 1));
server.stdout.on("data", (d) => { const port = /listening on http\S+:(\d+)/.exec(d)?.[1]; if (port) console.log(port, links.address().port); });
