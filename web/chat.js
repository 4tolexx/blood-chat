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
/** Messages loaded at a time. */
const PAGE = 50;
/** After more missed events than this, a conversation begins again with its newest. */
const MOST_MISSED = 100;
/** The version of PROTOCOL.md that this page speaks. */
const PROTOCOL = 2;
const TYPING_EVERY_MS = 3_000;
const TYPING_SHOWN_MS = 5_000;

/** A conversation. `key` is what stands in the address: the name of the other person. */
class Talk {
  /** Missing until the first message to someone new is stored. */
  id = null;
  kind = "pair";
  name = "";
  role = "member";
  /** Name -> how far they have read, as far as we may know. */
  members = new Map();
  /** The numbers of the first and the last event that there is for us, and of the last one we have read. */
  first = 1;
  last = 0;
  read = 0;
  /** How far the server knows that we have read. */
  reported = 0;
  /** Messages of others after `read`. The server stops counting at 100. */
  unread = 0;
  newest = null;
  /** What we hold: every event from the number `from` to `to`. Both are 0 when that is nothing. */
  events = [];
  /** Messages without a number yet, or with one that comes after a hole. */
  waiting = [];
  /** Name -> the timer that ends "is writing". */
  typing = new Map();
  /** The person wants to see what came before. */
  earlier = false;

  constructor(key) { this.key = key; }

  get from() { return this.events[0]?.n ?? 0; }
  get to() { return this.events.at(-1)?.n ?? 0; }
  /** Whether there is more before what we hold. */
  get hasEarlier() { return this.from > this.first; }
  /** What a person sees of it, oldest first. */
  get messages() { return [...this.events.filter((e) => e.kind === "message"), ...this.waiting]; }
  get latest() { return this.waiting.at(-1) ?? this.newest; }
  /** The number up to which every other person has read. */
  get readByAll() {
    const others = [...this.members].filter(([name]) => name !== this.me).map(([, m]) => m.read);
    return others.length ? Math.min(...others) : 0;
  }
}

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
    this.talks = new Map();
    this.byId = new Map();
    /** The key of the conversation on the screen. Only its history is loaded. */
    this.opened = null;
    this.connected = false;
    /** The whole list has arrived, so what we show of it is complete. */
    this.live = false;
    /** The last conversation of the list that came, and what we asked for and still wait for. */
    this.listed = 0;
    this.asked = null;
    /** Something is in the list that we don't know, so it is read again, once the reading under way is done. */
    this.stale = this.again = false;
    /** The server speaks a newer protocol than this page. */
    this.outdated = false;
    /** Sent but not acked, by client_id. Kept in the tab's storage so that a reload loses nothing. */
    this.outbox = new Map();
    /** Name -> online or not. Someone missing is someone we aren't told about. */
    this.online = new Map();
    /** Name -> the timer that will show them offline. */
    this.leaving = new Map();
    this.lastTyping = {};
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

  /** Shows this conversation, or none, from now on, and loads what is missing of its newest messages. */
  open(key) {
    if (key !== this.opened && this.talks.has(this.opened)) this.trim(this.opened, PAGE);
    this.opened = key;
    this.next();
  }

  /** Loads the messages before those we hold. */
  earlier(key) {
    const talk = this.talks.get(key);
    if (!talk?.hasEarlier) return;
    talk.earlier = true;
    this.next();
  }

  /** Whether something of this conversation is still on its way. */
  loading(key) {
    const talk = this.talks.get(key);
    return this.connected && talk !== undefined && (this.asked?.conversation === talk.id || this.missing(talk) !== null);
  }

  /** Lets go of all but the newest `n` events, which are loaded again when someone wants them. */
  trim(key, n) {
    const talk = this.talks.get(key);
    if (talk.events.length > n) talk.events.splice(0, talk.events.length - n);
  }

  send(key, body) {
    const clientId = crypto.randomUUID();
    this.queue(clientId, key, body);
    this.saveOutbox();
    this.post(this.outbox.get(clientId));
    this.lastTyping = {};
    this.changed();
  }

  unread(key) { return this.talks.get(key)?.unread ?? 0; }

  markRead(key) {
    const talk = this.talks.get(key);
    if (!talk?.unread || talk.to <= talk.read) return;
    this.readUpTo(talk, talk.to);
    this.report(talk);
  }

  /** The person is writing in this conversation. Call it as often as you like. */
  writing(key) {
    if (!this.live || !this.online.get(key)) return;
    if (this.lastTyping.key === key && Date.now() - this.lastTyping.at < TYPING_EVERY_MS) return;
    this.lastTyping = { key, at: Date.now() };
    // Never answered, so silence after it means nothing.
    this.socket.send(JSON.stringify({ type: "typing", conversation: this.talks.get(key).id }));
  }

  /** Reconnects now if the connection is down, and finds out whether it only looks alive. */
  wake() {
    if (this.stopped) return;
    if (!this.socket) this.connect();
    else if (this.connected && !this.asked) this.transmit({ type: "ping" });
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
    const { status, name, mustConfirm, protocol } = await whoAmI();
    this.checking = false;
    if (this.stopped) return;
    if (status === 401 || (name && name !== this.me)) return this.end();
    if (!name) return this.retry();
    if (mustConfirm) { this.stop(); return this.unconfirmed(); }
    if (protocol !== PROTOCOL) {
      this.stop();
      this.outdated = true;
      return this.changed();
    }
    const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws?protocol=${PROTOCOL}`);
    this.socket = socket;
    this.expectReply();
    socket.onopen = () => {
      // Connecting and answering have ten seconds each, or a slow network would never get through.
      this.answered();
      this.connected = true;
      // Unsent messages go before the list, so that the history can't show them a second time.
      for (const m of this.outbox.values()) this.post(m);
      this.next();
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
    this.socket = this.asked = null;
    this.connected = this.live = this.stale = this.again = false;
    this.listed = 0;
    this.answered();
    this.online.clear();
    for (const timer of this.leaving.values()) clearTimeout(timer);
    this.leaving.clear();
    for (const talk of this.talks.values()) for (const name of [...talk.typing.keys()]) this.stopTyping(talk, name);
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

  /** Asks for the next page of what we need: the list first, then what is missing of the open conversation. The
      server answers one such request at a time. */
  next() {
    if (!this.connected || this.asked) return;
    const talk = this.talks.get(this.opened);
    this.asked = this.live && !this.stale ? talk && this.missing(talk) : { type: "sync", after: this.listed };
    if (this.asked) this.transmit(this.asked);
  }

  /** The request for what we still need of an open conversation, or null. */
  missing(talk) {
    if (!talk.id) return null;
    const history = { type: "history", conversation: talk.id };
    if (talk.to < talk.last) return !talk.to || talk.last - talk.to > MOST_MISSED ? { ...history, limit: PAGE } : { ...history, after: talk.to, limit: MOST_MISSED };
    return talk.hasEarlier && (talk.earlier || talk.events.length < PAGE) ? { ...history, before: talk.from, limit: PAGE } : null;
  }

  /** Tells the server how far we have read, unless it knows. */
  report(talk) {
    if (this.live && talk.id && talk.read > talk.reported) this.transmit({ type: "read", conversation: talk.id, up_to: talk.read });
  }

  reportAll() { for (const talk of this.talks.values()) this.report(talk); }

  post(m) {
    if (!this.connected || !this.outbox.has(m.clientId)) return;
    const id = this.talks.get(m.to)?.id;
    this.transmit({ type: "send", client_id: m.clientId, ...(id ? { conversation: id } : { to: m.to }), body: m.body });
  }

  // What the server says.

  receive(msg) {
    this.answered();
    this.failures = 0;
    this.heardAt = Date.now();
    switch (msg.type) {
      case "conversation": this.described(msg); break;
      case "sync_done": this.synced(msg); break;
      case "history": this.told(msg); break;
      case "event": this.happened(msg); break;
      case "ack": this.stored(msg); break;
      case "read": this.moved(msg); break;
      case "presence": this.presence(msg); break;
      case "typing": this.startTyping(msg); break;
      case "account": this.account(msg.changed); break;
      case "error": this.refused(msg); break;
    }
    this.next();
    if (this.socket && (this.asked || this.outbox.size)) this.expectReply();
    // Drawing after each conversation of a long list would only slow it down.
    if (msg.type !== "conversation") this.changed();
  }

  /** How a conversation stands. It can tell less than we know already, because events come meanwhile. */
  described({ id, kind, name, role, first, last, read, members, unread, newest }) {
    if (kind !== "pair") return;
    const key = members.find((m) => m.user !== this.me)?.user ?? this.me;
    let talk = this.byId.get(id);
    if (talk && talk.key !== key) {
      // Whoever it was has deleted their account, and with it their name, which stands in what we hold.
      this.talks.delete(talk.key);
      talk.key = key;
      talk.events = [];
      this.talks.set(key, talk);
    }
    talk ??= this.talk(key);
    this.byId.set(id, talk);
    const news = talk.events.filter((e) => e.n > last);
    Object.assign(talk, { id, kind, name, role, first, reported: read, last: Math.max(talk.last, last) });
    for (const { user, role, read, online } of members) {
      talk.members.set(user, { role, read: Math.max(talk.members.get(user)?.read ?? 0, read) });
      if (online !== undefined) this.presence({ user, online });
    }
    if (newest && !(talk.newest?.n > newest.n)) talk.newest = this.mark(newest);
    talk.unread = unread + news.filter((e) => this.counts(e)).length;
    talk.read = Math.max(talk.read, read);
    this.recount(talk);
  }

  synced({ last, more }) {
    this.asked = null;
    this.listed = last;
    if (more) return;
    this.live = true;
    this.stale = this.again;
    this.again = false;
    if (this.stale) this.listed = 0;
    // What was read just before the last connection broke may not have reached the server.
    this.reportAll();
  }

  /** A stretch of a conversation. It continues what we hold, at one end or the other, or takes its place. */
  told({ conversation, first, last, events }) {
    const talk = this.byId.get(conversation), { before } = this.asked ?? {};
    this.asked = null;
    if (!talk) return;
    talk.earlier = false;
    if (!first) {
      // There is nothing more, whatever we were told before. Asking again wouldn't change that.
      if (before) talk.first = talk.from;
      else talk.last = talk.to;
      return;
    }
    // An element belongs to its message, which may have been here before it had a number.
    const next = events.map((e) => this.claim(talk, e));
    if (first > talk.to + 1) talk.events = next;
    // Otherwise it is from before we let go of what it continued.
    else if (last >= talk.from - 1) talk.events = [...next.filter((e) => e.n < talk.from), ...talk.events, ...next.filter((e) => e.n > talk.to)];
    talk.last = Math.max(talk.last, last);
  }

  happened({ conversation, event }) {
    let talk = this.byId.get(conversation);
    if (!talk) {
      // It began just now. Only the first message says whose it is, and only to someone else than its writer: my own
      // from another device names nobody, so the list is asked for again.
      if (event.by === this.me) return this.relist();
      talk = this.talk(event.by);
      this.begin(talk, conversation);
    }
    this.stopTyping(talk, event.by);
    this.add(talk, event);
  }

  stored({ client_id, conversation, n, created_at }) {
    const m = this.outbox.get(client_id);
    if (!m) return;
    this.settle(m);
    const talk = this.byId.get(conversation) ?? this.talk(m.to);
    if (!talk.id) this.begin(talk, conversation);
    // Already here, when the same message was sent twice and the first ack was lost.
    if (n <= talk.to) talk.waiting.splice(talk.waiting.indexOf(m), 1);
    else this.add(talk, Object.assign(m, { n, kind: "message", by: this.me, at: created_at }));
  }

  /** The conversation of two people is stored now, so it has an id. */
  begin(talk, id) {
    talk.id = id;
    this.byId.set(id, talk);
    for (const name of [talk.key, this.me]) talk.members.set(name, { role: "member", read: 0 });
  }

  /** Adds a new event. */
  add(talk, event) {
    if (event.n <= talk.to) return;
    this.mark(event);
    const follows = event.n === talk.to + 1 || !talk.to;
    // After a hole, one of mine waits with those that aren't stored, so that it doesn't vanish until the rest comes.
    if (follows) talk.events.push(this.claim(talk, event));
    else if (talk.key !== this.opened) talk.events = [this.claim(talk, event)];
    if (event.n > talk.last) {
      talk.last = event.n;
      if (this.counts(event) && event.n > talk.read) talk.unread++;
      if (event.kind === "message") talk.newest = event;
    }
  }

  /** The event as we show it: my own message keeps the object that it was written as, and stops waiting. */
  claim(talk, event) {
    const i = talk.waiting.findIndex((m) => m === event || m.n === event.n);
    return i < 0 ? this.mark(event) : talk.waiting.splice(i, 1)[0];
  }

  mark(event) {
    event.mine = event.by === this.me;
    return event;
  }

  /** Whether an event is one that the person may want to know of. */
  counts(event) { return event.kind === "message" && event.by !== this.me; }

  /** A conversation that I began on another device. */
  relist() {
    if (this.asked?.type === "sync") { this.again = true; return; }
    this.stale = true;
    this.listed = 0;
  }

  /** A read position moved, ours or theirs. News can be older than what we know. */
  moved({ conversation, by, up_to }) {
    const talk = this.byId.get(conversation);
    if (!talk) return;
    const member = talk.members.get(by);
    if (member) member.read = Math.max(member.read, up_to);
    if (by !== this.me) return;
    talk.reported = Math.max(talk.reported, up_to);
    this.readUpTo(talk, up_to);
  }

  readUpTo(talk, n) {
    if (n <= talk.read) return;
    talk.read = n;
    this.recount(talk);
  }

  recount(talk) {
    // What we hold can be counted. Of the rest we know only that it can't be more than there are events.
    const known = talk.from && talk.from <= talk.read + 1 && talk.to === talk.last;
    talk.unread = known ? talk.events.filter((e) => e.n > talk.read && this.counts(e)).length : Math.min(talk.unread, talk.last - talk.read);
  }

  presence({ user, online }) {
    clearTimeout(this.leaving.get(user));
    this.leaving.delete(user);
    if (online || !this.online.get(user)) { this.online.set(user, online); return; }
    if (this.talks.has(user)) this.stopTyping(this.talks.get(user), user);
    this.leaving.set(user, setTimeout(() => { this.leaving.delete(user); this.online.set(user, false); this.changed(); }, OFFLINE_AFTER_MS));
  }

  startTyping({ conversation, by }) {
    const talk = this.byId.get(conversation);
    if (!talk) return;
    clearTimeout(talk.typing.get(by));
    talk.typing.set(by, setTimeout(() => { talk.typing.delete(by); this.changed(); }, TYPING_SHOWN_MS));
  }

  stopTyping(talk, name) {
    clearTimeout(talk.typing.get(name));
    talk.typing.delete(name);
  }

  refused({ code, client_id }) {
    const again = code === "try_again" || code === "slow_down";
    const m = this.outbox.get(client_id);
    const { socket, asked } = this;
    if (m && again) setTimeout(() => socket === this.socket && this.post(m), RETRY_MS);
    else if (m) {
      m.failed = code;
      this.settle(m);
    } else if (again) setTimeout(() => {
      if (socket !== this.socket) return;
      // It doesn't say which request failed. Asking twice does no harm.
      if (asked && asked === this.asked) this.transmit(asked);
      this.reportAll();
    }, RETRY_MS);
  }

  // Bookkeeping.

  queue(clientId, to, body) {
    const m = { clientId, mine: true, to, body, at: Date.now() };
    this.outbox.set(clientId, m);
    this.talk(to).waiting.push(m);
  }

  settle(m) {
    this.outbox.delete(m.clientId);
    this.saveOutbox();
  }

  talk(key) {
    if (!this.talks.has(key)) {
      const talk = new Talk(key);
      talk.me = this.me;
      this.talks.set(key, talk);
    }
    return this.talks.get(key);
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
    return { status: r.status, name: user.username, mustConfirm: user.must_confirm === true, protocol: user.protocol };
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
