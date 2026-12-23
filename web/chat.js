// The connection and the conversations, as PROTOCOL.md describes them. Knows nothing about the page.

const REPLY_MS = 10_000;
const MAX_WAIT_MS = 30_000;
const RETRY_MS = 1_500;

export class Chat {
  /** `changed` runs after anything a person could see has changed, `ended` when the session is over. */
  constructor(me, { changed, ended }) {
    this.me = me;
    this.changed = changed;
    this.ended = ended;
    /** Name of the other person -> messages, oldest first, with those not yet stored at the end. */
    this.talks = new Map();
    this.connected = false;
    /** The history has arrived, so what we show is complete. */
    this.live = false;
    this.byId = new Map();
    /** Sent but not acked, by client_id. Kept in the tab's storage so that a reload loses nothing. */
    this.outbox = new Map();
    this.lastId = 0;
    this.failures = 0;
    this.stopped = false;
    this.read = load(localStorage, this.readKey()) ?? null;
    for (const { clientId, to, body } of load(sessionStorage, this.outboxKey()) ?? []) this.queue(clientId, to, body);
    this.connect();
  }

  // What the page asks for.

  send(to, body) {
    const clientId = crypto.randomUUID();
    this.queue(clientId, to, body);
    this.saveOutbox();
    this.post(this.outbox.get(clientId));
    this.changed();
  }

  unread(peer) {
    if (!this.read) return 0;
    const seen = this.read.peers[peer] ?? this.read.before;
    let n = 0;
    for (const m of this.talks.get(peer) ?? []) if (!m.mine && m.id > seen) n++;
    return n;
  }

  markRead(peer) {
    if (!this.unread(peer)) return;
    this.read.peers[peer] = this.talks.get(peer).findLast((m) => m.id).id;
    this.saveRead();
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
    sessionStorage.removeItem(this.outboxKey());
    this.read = { before: this.lastId, peers: {} };
    this.saveRead();
  }

  stop() {
    this.stopped = true;
    this.drop();
    clearTimeout(this.reconnect);
  }

  // The connection.

  async connect() {
    clearTimeout(this.reconnect);
    if (this.socket || this.checking || this.stopped) return;
    if (this.failures) {
      // A browser doesn't say why a WebSocket was refused, so ask whether we are still logged in.
      this.checking = true;
      const status = await fetch("/me").then((r) => r.status, () => 0);
      this.checking = false;
      if (this.stopped) return;
      if (status === 401) return this.end();
      if (status !== 200) return this.retry();
    }
    const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
    this.socket = socket;
    this.expectReply();
    socket.onopen = () => {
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
    clearTimeout(this.overdue);
    this.overdue = null;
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
    this.forget();
    this.ended();
  }

  /** A connection can be dead without the browser noticing, so silence after a request ends it. */
  expectReply() {
    this.overdue ??= setTimeout(() => { this.drop(); this.retry(); }, REPLY_MS);
  }

  transmit(message) {
    this.socket.send(JSON.stringify(message));
    this.expectReply();
  }

  sync() {
    this.syncing = true;
    this.transmit({ type: "sync", after_id: this.lastId });
  }

  post(m) {
    if (this.connected && this.outbox.has(m.clientId)) this.transmit({ type: "send", client_id: m.clientId, to: m.to, body: m.body });
  }

  // What the server says.

  receive(msg) {
    clearTimeout(this.overdue);
    this.overdue = null;
    this.failures = 0;
    switch (msg.type) {
      case "ack": this.stored(msg); break;
      case "message": this.arrived(msg); break;
      case "sync_done": this.synced(msg); break;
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
    if (!this.read) {
      // The first time in this browser there is no telling what was read elsewhere.
      this.read = { before: this.lastId, peers: {} };
      this.saveRead();
    }
  }

  refused({ code, client_id }) {
    const again = code === "try_again" || code === "slow_down";
    const m = this.outbox.get(client_id);
    const socket = this.socket;
    if (m && again) setTimeout(() => socket === this.socket && this.post(m), RETRY_MS);
    else if (m) {
      m.failed = code;
      this.settle(m);
    } else if (again && this.syncing) setTimeout(() => socket === this.socket && this.sync(), RETRY_MS);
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

  readKey() { return `read:${this.me}`; }
  outboxKey() { return `outbox:${this.me}`; }
  saveRead() { save(localStorage, this.readKey(), this.read); }
  saveOutbox() {
    save(sessionStorage, this.outboxKey(), [...this.outbox.values()].map(({ clientId, to, body }) => ({ clientId, to, body })));
  }
}

// Storage can be full, switched off or damaged. The chat works without it.
function load(storage, key) {
  try { return JSON.parse(storage.getItem(key)); } catch { return null; }
}

function save(storage, key, value) {
  try { storage.setItem(key, JSON.stringify(value)); } catch { /* see above */ }
}
