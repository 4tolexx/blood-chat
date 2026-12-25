// Stands in for Google, as far as logging in with it goes, and is as strict about it. The tests use it instead
// of the real one, and it also takes the place of the local program that leads there. Needs Node 22 and no packages.
import http from "node:http";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

export const ID = "us.apps.example", SECRET = "s3cret/of ours&more";

export class Google {
  /** Every question the server asked, as its fields. */
  questions = [];
  #codes = new Map();
  #held = false;
  #waiting = [];

  static async open(port = 0) {
    const google = new Google();
    google.server = http.createServer((req, res) => google.#answer(req, res));
    await new Promise((ok, no) => google.server.once("error", no).listen(port, "127.0.0.1", ok));
    google.port = google.server.address().port;
    return google;
  }
  hold() { this.#held = true; }
  release() { this.#held = false; for (const go of this.#waiting.splice(0)) go(); }
  close() { this.server.close(); this.server.closeAllConnections(); }

  /** Someone opens the address that the server sent them to, and agrees. Answers where Google sends them back to.
      `claims` go into the answer, over the right ones. With `raw`, that is the whole answer. */
  agree(url, person, { claims = {}, raw, status = 200 } = {}) {
    const to = new URL(url), q = Object.fromEntries(to.searchParams);
    assert.equal(to.origin + to.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(q.client_id, ID); assert.equal(q.response_type, "code"); assert.equal(q.scope, "openid email");
    assert.equal(q.code_challenge_method, "S256"); assert.equal(q.prompt, "select_account");
    for (const secret of [q.state, q.nonce, q.code_challenge]) assert.ok(secret.length >= 43, "too easy to guess");
    const code = `4/0A${randomBytes(20).toString("base64")}`;
    this.#codes.set(code, { q, raw, status, claims: { iss: "https://accounts.google.com", aud: ID, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600, nonce: q.nonce, email_verified: true, ...person, ...claims } });
    const back = new URL(q.redirect_uri);
    for (const [k, v] of Object.entries({ state: q.state, code, scope: "email openid", authuser: "0", prompt: "none" })) back.searchParams.set(k, v);
    return back;
  }
  /** They say no. */
  static refuse(url) {
    const q = new URL(url).searchParams, back = new URL(q.get("redirect_uri"));
    back.searchParams.set("error", "access_denied"); back.searchParams.set("state", q.get("state"));
    return back;
  }

  async #answer(req, res) {
    let text = "";
    for await (const part of req) text += part;
    const f = Object.fromEntries(new URLSearchParams(text));
    this.questions.push(f);
    if (this.#held) await new Promise((r) => this.#waiting.push(r));
    const say = (status, body) => { if (!res.destroyed) res.writeHead(status, { "Content-Type": "application/json" }).end(typeof body === "string" ? body : JSON.stringify(body)); };
    const known = this.#codes.get(f.code);
    // A code is good for one question, right or wrong.
    this.#codes.delete(f.code);
    if (req.method !== "POST" || req.url !== "/token" || f.grant_type !== "authorization_code") return say(400, { error: "invalid_request" });
    if (f.client_id !== ID || f.client_secret !== SECRET) return say(401, { error: "invalid_client" });
    if (!known || f.redirect_uri !== known.q.redirect_uri || createHash("sha256").update(f.code_verifier ?? "").digest("base64url") !== known.q.code_challenge) return say(400, { error: "invalid_grant" });
    if (known.raw !== undefined) return say(known.status, known.raw);
    const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    say(known.status, { access_token: "ya29.x", expires_in: 3599, scope: "openid email", token_type: "Bearer", id_token: `${part({ alg: "RS256", typ: "JWT" })}.${part(known.claims)}.${randomBytes(256).toString("base64url")}` });
  }
}
