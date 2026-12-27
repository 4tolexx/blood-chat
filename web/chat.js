// The connection and the conversations, as PROTOCOL.md describes them. Knows nothing about the page.

const OUTBOX = "outbox:";

/** Whose messages wait in this tab to be sent, and how many, or null. A tab outlives its login, as when a phone puts it away. */
export function waitingHere() {
  try {
    for (const key of Object.keys(sessionStorage)) {
      const count = key.startsWith(OUTBOX) ? load(sessionStorage, key)?.length : 0;
      if (count) return { name: key.slice(OUTBOX.length), count };
    }
  } catch { /* Storage can be switched off. */ }
  return null;
}
const REPLY_MS = 10_000;
const MAX_WAIT_MS = 30_000;
const RETRY_MS = 1_500;
/** Someone who reloads a page is gone for a moment only, so wait before saying it. */
const OFFLINE_AFTER_MS = 3_000;
/** After this long without a word, ask whether the connection still works. */
const QUIET_MS = 60_000;
const TYPING_EVERY_MS = 3_000;
const TYPING_SHOWN_MS = 5_000;

export class Chat {
  /**
   * `changed` runs after anything a person could see has changed. `ended` runs when the session is over
   * and gets the number of messages still unsent, which wait in this tab until `me` logs in here again.
   * `unconfirmed` runs when the server wants a confirmed email address first. Unsent messages wait then, too.
   * `account` runs when a way into the account was changed elsewhere, and gets which: "recovery" or "email".
   */
  constructor(me, { changed, ended, unconfirmed, account }) {
    this.me = me;
    this.changed = changed;
    this.ended = ended;
    this.unconfirmed = unconfirmed;
    this.account = account;
    /** Name of the other person -> messages, oldest first, with those not yet stored at the end. */
    this.talks = new Map();
    this.connected = false;
    /** The history has arrived, so what we show is complete. */
    this.live = false;
    this.byId = new Map();
    /** Sent but not acked, by client_id. Kept in the tab's storage so that a reload loses nothing. */
    this.outbox = new Map();
    /** Name -> the last id we have read from them, and they from us. */
    this.read = new Map();
    this.readByPeer = new Map();
    /** Name -> the last id of theirs that the server knows we have read. */
    this.reported = new Map();
    /** Name -> online or not. Someone missing is someone we aren't told about. */
    this.online = new Map();
    /** Name -> the timer that will show them offline. */
    this.leaving = new Map();
    /** Name -> the timer that ends "is writing". */
    this.typing = new Map();
    this.lastTyping = {};
    this.lastId = 0;
    this.failures = 0;
    this.stopped = false;
    // What an earlier person in this tab left unsent is not for this one to find.
    clear(sessionStorage, (key) => key.startsWith(OUTBOX) && key !== this.outboxKey());
    for (const { clientId, to, body } of load(sessionStorage, this.outboxKey()) ?? []) this.queue(clientId, to, body);
    this.heardAt = 0;
    this.heartbeat = setInterval(() => { if (this.live && Date.now() - this.heardAt > QUIET_MS) this.wake(); }, QUIET_MS / 4);
    this.connect();
  }

  // What the page asks for.

  send(to, body) {
    const clientId = crypto.randomUUID();
    this.queue(clientId, to, body);
    this.saveOutbox();
    this.post(this.outbox.get(clientId));
    this.lastTyping = {};
    this.changed();
  }

  unread(peer) {
    const seen = this.read.get(peer) ?? 0;
    let n = 0;
    for (const m of this.talks.get(peer) ?? []) if (!m.mine && m.id > seen) n++;
    return n;
  }

  markRead(peer) {
    if (!this.unread(peer)) return;
    this.read.set(peer, this.talks.get(peer).findLast((m) => m.id && !m.mine).id);
    this.report(peer);
  }

  /** The person is writing to `peer`. Call it as often as you like. */
  writing(peer) {
    if (!this.live || !this.online.get(peer)) return;
    if (this.lastTyping.peer === peer && Date.now() - this.lastTyping.at < TYPING_EVERY_MS) return;
    this.lastTyping = { peer, at: Date.now() };
    // Never answered, so silence after it means nothing.
    this.socket.send(JSON.stringify({ type: "typing", to: peer }));
  }

  /** Reconnects now if the connection is down, and finds out whether it only looks alive. */
  wake() {
    if (this.stopped) return;
    if (!this.socket) this.connect();
    else if (this.connected && !this.syncing) this.sync();
  }

  /** Leaves nothing about this person's conversations in the browser. */
  forget() {
    this.stop();
    clear(sessionStorage, (key) => key.startsWith(OUTBOX));
  }

  stop() {
    this.stopped = true;
    clearInterval(this.heartbeat);
    this.drop();
    clearTimeout(this.reconnect);
  }

  // The connection.

  async connect() {
    clearTimeout(this.reconnect);
    if (this.socket || this.checking || this.stopped) return;
    // The browser sends whatever session it has now, and another tab may have logged in as someone
    // else since. It also doesn't say why it refused a WebSocket. So ask first who we are.
    this.checking = true;
    const { status, name, mustConfirm } = await whoAmI();
    this.checking = false;
    if (this.stopped) return;
    if (status === 401 || (name && name !== this.me)) return this.end();
    if (!name) return this.retry();
    if (mustConfirm) { this.stop(); return this.unconfirmed(); }
    const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
    this.socket = socket;
    this.expectReply();
    socket.onopen = () => {
      // Connecting and answering have ten seconds each, or a slow network would never get through.
      this.answered();
      this.connected = true;
      // Unsent messages go before the sync, so that its answer can't show them a second time.
      for (const m of this.outbox.values()) this.post(m);
      this.sync();
      this.changed();
    };
    socket.onmessage = (e) => this.receive(JSON.parse(e.data));
    socket.onclose = (e) => {
      this.drop();
      if (e.code === 4001) this.end();
      else this.retry();
    };
  }

  drop() {
    const socket = this.socket;
    this.socket = null;
    this.connected = this.live = this.syncing = false;
    this.answered();
    this.online.clear();
    for (const timer of this.leaving.values()) clearTimeout(timer);
    this.leaving.clear();
    for (const peer of [...this.typing.keys()]) this.stopTyping(peer);
    if (!socket) return;
    socket.onopen = socket.onmessage = socket.onclose = null;
    socket.close();
  }

  retry() {
    if (this.stopped) return;
    // The random part keeps thousands of clients from all returning in the same instant.
    const wait = Math.min(MAX_WAIT_MS, 500 * 2 ** this.failures++) * (0.5 + Math.random() / 2);
    clearTimeout(this.reconnect);
    this.reconnect = setTimeout(() => this.connect(), wait);
    this.changed();
  }

  end() {
    const unsent = this.outbox.size;
    if (unsent) this.stop();
    else this.forget();
    this.ended(unsent);
  }

  /** A connection can be dead without the browser noticing, so silence after a request ends it. */
  expectReply() {
    this.overdue ??= setTimeout(() => { this.drop(); this.retry(); }, REPLY_MS);
  }

  answered() {
    clearTimeout(this.overdue);
    this.overdue = null;
  }

  transmit(message) {
    this.socket.send(JSON.stringify(message));
    this.expectReply();
  }

  sync() {
    this.syncing = true;
    this.transmit({ type: "sync", after_id: this.lastId });
  }

  /** Tells the server how far we have read, unless it knows. */
  report(peer) {
    const up_to = this.read.get(peer);
    if (this.live && up_to > (this.reported.get(peer) ?? 0)) this.transmit({ type: "read", from: peer, up_to });
  }

  reportAll() { for (const peer of this.read.keys()) this.report(peer); }

  post(m) {
    if (this.connected && this.outbox.has(m.clientId)) this.transmit({ type: "send", client_id: m.clientId, to: m.to, body: m.body });
  }

  // What the server says.

  receive(msg) {
    this.answered();
    this.failures = 0;
    this.heardAt = Date.now();
    switch (msg.type) {
      case "ack": this.stored(msg); break;
      case "message": this.arrived(msg); break;
      case "sync_done": this.synced(msg); break;
      case "read": this.moved(msg); break;
      case "presence": this.presence(msg); break;
      case "typing": this.startTyping(msg.from); break;
      case "account": this.account(msg.changed); break;
      case "error": this.refused(msg); break;
    }
    if (this.socket && (this.syncing || this.outbox.size)) this.expectReply();
    // Drawing page after page of history would only slow it down.
    if (this.live || msg.type !== "message") this.changed();
  }

  arrived({ id, from, to, body, created_at }) {
    this.lastId = Math.max(this.lastId, id);
    if (this.byId.has(id)) return;
    const mine = from === this.me;
    if (!mine) this.stopTyping(from);
    this.place({ id, mine, to, body, at: created_at }, mine ? to : from);
  }

  stored({ client_id, id, created_at }) {
    const m = this.outbox.get(client_id);
    if (!m) return;
    this.settle(m);
    const talk = this.talks.get(m.to);
    talk.splice(talk.indexOf(m), 1);
    if (!this.byId.has(id)) this.place(Object.assign(m, { id, at: created_at }), m.to);
  }

  synced({ last_id, more }) {
    this.lastId = Math.max(this.lastId, last_id);
    if (more) return this.sync();
    this.syncing = false;
    this.live = true;
    // What was read just before the last connection broke may not have reached the server.
    this.reportAll();
  }

  /** A read position moved, ours or theirs. News can be older than what we know. */
  moved({ by, from, up_to }) {
    const raise = (map, peer) => map.set(peer, Math.max(map.get(peer) ?? 0, up_to));
    if (by !== this.me) return raise(this.readByPeer, by);
    raise(this.read, from);
    raise(this.reported, from);
  }

  presence({ user, online }) {
    clearTimeout(this.leaving.get(user));
    this.leaving.delete(user);
    if (online || !this.online.get(user)) { this.online.set(user, online); return; }
    this.stopTyping(user);
    this.leaving.set(user, setTimeout(() => { this.leaving.delete(user); this.online.set(user, false); this.changed(); }, OFFLINE_AFTER_MS));
  }

  startTyping(peer) {
    clearTimeout(this.typing.get(peer));
    this.typing.set(peer, setTimeout(() => { this.typing.delete(peer); this.changed(); }, TYPING_SHOWN_MS));
  }

  stopTyping(peer) {
    clearTimeout(this.typing.get(peer));
    this.typing.delete(peer);
  }

  refused({ code, client_id }) {
    const again = code === "try_again" || code === "slow_down";
    const m = this.outbox.get(client_id);
    const socket = this.socket;
    if (m && again) setTimeout(() => socket === this.socket && this.post(m), RETRY_MS);
    else if (m) {
      m.failed = code;
      this.settle(m);
    } else if (again) setTimeout(() => socket === this.socket && (this.syncing ? this.sync() : this.reportAll()), RETRY_MS);
  }

  // Bookkeeping.

  queue(clientId, to, body) {
    const m = { clientId, mine: true, to, body, at: Date.now() };
    this.outbox.set(clientId, m);
    this.talk(to).push(m);
  }

  settle(m) {
    this.outbox.delete(m.clientId);
    this.saveOutbox();
  }

  talk(peer) {
    if (!this.talks.has(peer)) this.talks.set(peer, []);
    return this.talks.get(peer);
  }

  /** Puts a stored message where its id belongs, which is nearly always at the end. */
  place(m, peer) {
    this.byId.set(m.id, m);
    const talk = this.talk(peer);
    let i = talk.length;
    while (i > 0 && !(talk[i - 1].id < m.id)) i--;
    talk.splice(i, 0, m);
  }

  outboxKey() { return OUTBOX + this.me; }
  saveOutbox() {
    save(sessionStorage, this.outboxKey(), [...this.outbox.values()].map(({ clientId, to, body }) => ({ clientId, to, body })));
  }
}

/** Who the server says we are. `name` is missing unless someone is logged in, and `status` 0 without an answer. */
async function whoAmI() {
  try {
    const r = await fetch("/me", { signal: AbortSignal.timeout(REPLY_MS) });
    const user = r.ok ? await r.json() : {};
    return { status: r.status, name: user.username, mustConfirm: user.must_confirm === true };
  } catch { return { status: 0 }; }
}

// Storage can be full, switched off or damaged. The chat works without it.
function clear(storage, matches) {
  try { for (const key of Object.keys(storage)) if (matches(key)) storage.removeItem(key); } catch { /* see above */ }
}

function load(storage, key) {
  try { return JSON.parse(storage.getItem(key)); } catch { return null; }
}

function save(storage, key, value) {
  try { storage.setItem(key, JSON.stringify(value)); } catch { /* see above */ }
}
