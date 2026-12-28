// The connection and the conversations, as PROTOCOL.md describes them. Knows nothing about the page.
import { isGone, isGroup } from "/look.js";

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
/** Fewer messages than this don't fill a screen, however many edits and deletions came between them. */
const FEW = 20;
/** After more missed events than this, a conversation begins again with its newest. */
const MOST_MISSED = 100;
/** The version of PROTOCOL.md that this page speaks. */
const PROTOCOL = 2;
const TYPING_EVERY_MS = 3_000;
const TYPING_SHOWN_MS = 5_000;
/** What can happen to a group. */
const CHANGES = new Set(["created", "added", "joined", "left", "removed", "promoted", "renamed"]);
export const isChange = (m) => CHANGES.has(m.kind);

/** A conversation. `key` is what stands in the address: the name of the other person, or `group-` and the id. */
class Talk {
  /** Missing until the first message to someone new is stored. */
  id = null;
  kind = "pair";
  name = "";
  /** For a group also "admin", "left" and "invited". */
  role = "member";
  /** Who is asked to join, if we may know, and when it is us, by whom and how many are in it. */
  invited = [];
  invitedBy = "";
  size = 0;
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
  /** The person wants to see what came before, or all from the number `reach` on. */
  earlier = false;
  reach = 0;
  /** Number -> what I have changed about that message, until the server has it. */
  changes = new Map();
  /** Messages that others answer and that we don't hold: their numbers while we want them, then what they are. */
  wanted = new Set();
  quoted = new Map();
  /** How many messages I took out of my view, as far as we know. */
  hides = null;

  constructor(key) {
    this.key = key;
    if (isGroup(key)) this.kind = "group";
  }

  get inside() { return this.role === "member" || this.role === "admin"; }
  /** Whether we can write in it. */
  get writable() { return this.inside && !isGone(this.key); }

  get from() { return this.events[0]?.n ?? 0; }
  get to() { return this.events.at(-1)?.n ?? 0; }
  /** Whether there is more before what we hold. */
  get hasEarlier() { return this.from > this.first; }
  /** What a person sees of it, oldest first. */
  get messages() { return [...this.events.filter((e) => (e.kind === "message" || isChange(e)) && !e.hidden && this.changes.get(e.n)?.type !== "hide"), ...this.waiting]; }
  /** What we know of the event `n`, if anything. */
  at(n) { return this.held(n) ?? this.waiting.find((m) => m.n === n) ?? this.quoted.get(n); }
  /** The numbers only go up. Some are left out for someone who was away from a group. */
  held(n) {
    const { events, from } = this;
    if (!from || events[n - from]?.n === n) return events[n - from];
    let low = 0, high = events.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (events[middle].n < n) low = middle + 1;
      else high = middle;
    }
    return events[low]?.n === n ? events[low] : undefined;
  }
  /** Lets go of everything we hold, to load it again. */
  empty() {
    this.events = [];
    this.quoted.clear();
  }
  /** What stands in the list. A question to join waits at the top until it is answered. */
  get latest() { return this.role === "invited" ? { at: Number.MAX_SAFE_INTEGER } : this.waiting.at(-1) ?? this.newest; }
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
   * `unchanged` runs when the server refused an edit or a deletion, and gets it with the code of the error.
   * `account` runs when a way into the account was changed elsewhere, and gets which: "recovery" or "email".
   */
  constructor(me, { changed, ended, unconfirmed, unchanged, account }) {
    this.me = me;
    this.changed = changed;
    this.ended = ended;
    this.unconfirmed = unconfirmed;
    this.unchanged = unchanged;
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
    /** The number of the one message we asked for, because another one answers it. */
    this.single = 0;
    /** Something is in the list that we don't know, so it is read again, once the reading under way is done. */
    this.stale = this.again = false;
    /** The ids that came since the list was begun. A group that isn't among them at its end is gone. */
    this.seen = new Set();
    /** client_id -> a change of a group that we wait to hear of. */
    this.asks = new Map();
    /** Our answer to an invitation, until a conversation says what came of it. */
    this.answering = null;
    /** The server speaks a newer protocol than this page, or has conversations of a kind that it doesn't know. */
    this.outdated = false;
    /** Messages, edits, deletions and hidings that aren't acked, by client_id. Kept in the tab's storage so that a
        reload loses nothing. */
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
    for (const what of load(sessionStorage, this.outboxKey()) ?? []) this.queue(what);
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
    return this.connected && talk !== undefined && ((this.asked?.conversation === talk.id && !this.single) || this.missing(talk) !== null);
  }

  /** The message `n` of the open conversation, or null while it is still on its way. `missing` says that we can't have it. */
  find(key, n) {
    const talk = this.talks.get(key), found = talk?.at(n);
    if (found || !talk) return found ?? null;
    talk.wanted.add(n);
    this.next();
    return null;
  }

  /** Loads everything from the message `n` on. */
  reach(key, n) {
    this.talks.get(key).reach = n;
    this.next();
  }

  /** Lets go of all but the newest `n` events, which are loaded again when someone wants them. */
  trim(key, n) {
    const talk = this.talks.get(key);
    if (talk.events.length > n) talk.events.splice(0, talk.events.length - n);
  }

  /** `quote` is `{ n, from, to }`: the message that this one answers, and which characters of it. Without a part, both are 0. */
  send(key, body, quote) {
    this.submit({ type: "send", to: key, body, quote });
    this.lastTyping = {};
  }

  /** Gives my message `n` another text. */
  edit(key, n, body) { this.submit({ type: "edit", to: key, n, body }); }

  /** Takes the text of the message `n` from everyone. */
  remove(key, n) { this.submit({ type: "delete", to: key, n }); }

  /** Takes the message `n` out of my own view. */
  hide(key, n) { this.submit({ type: "hide", to: key, n }); }

  submit(what) {
    const m = this.queue({ clientId: crypto.randomUUID(), conversation: this.talks.get(what.to)?.id ?? undefined, ...what });
    this.saveOutbox();
    this.post(m);
    this.changed();
  }

  /** Asks for a change of a group. Answers `{ conversation, n }`, or `{ code }` when the server refuses or can't be reached. */
  ask(type, what) {
    if (!this.live) return Promise.resolve({ code: "offline" });
    const client_id = crypto.randomUUID(), message = { type, client_id, ...what };
    return new Promise((done) => {
      this.asks.set(client_id, { message, done });
      this.transmit(message);
    });
  }

  /** Joins a group that we are asked to join, or doesn't. */
  answer(key, accept) {
    if (!this.live) return;
    this.answering = { type: "answer", conversation: this.talks.get(key).id, accept };
    this.transmit(this.answering);
  }

  /** How much there is to look at: messages, or a question that waits for an answer. */
  unread(key) {
    const talk = this.talks.get(key);
    return talk?.role === "invited" ? 1 : talk?.unread ?? 0;
  }

  markRead(key) {
    const talk = this.talks.get(key);
    if (!talk?.unread || talk.to <= talk.read) return;
    this.readUpTo(talk, talk.to);
    this.report(talk);
  }

  /** The person is writing in this conversation. Call it as often as you like. */
  writing(key) {
    const talk = this.talks.get(key);
    if (!this.live || !(talk?.kind === "group" ? talk.inside && talk.members.size > 1 : this.online.get(key))) return;
    if (this.lastTyping.key === key && Date.now() - this.lastTyping.at < TYPING_EVERY_MS) return;
    this.lastTyping = { key, at: Date.now() };
    // Never answered, so silence after it means nothing.
    this.socket.send(JSON.stringify({ type: "typing", conversation: talk.id }));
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
    this.single = 0;
    this.answering = null;
    this.connected = this.live = this.stale = this.again = false;
    this.listed = 0;
    for (const { done } of this.asks.values()) done({ code: "offline" });
    this.asks.clear();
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

  /** Asks for the next page of what we need: the list first, then what is missing of the open conversation, then what
      is answered in it. The server answers one such request at a time. */
  next() {
    if (!this.connected || this.asked) return;
    const talk = this.talks.get(this.opened);
    this.asked = this.live && !this.stale ? talk && (this.missing(talk) ?? this.answers(talk)) : { type: "sync", after: this.listed };
    if (this.asked?.type === "sync" && !this.listed) this.seen.clear();
    if (this.asked) this.transmit(this.asked);
  }

  /** The request for what we still need of an open conversation, or null. */
  missing(talk) {
    if (!talk.id) return null;
    const history = { type: "history", conversation: talk.id };
    if (talk.to < talk.last) return !talk.to || talk.last - talk.to > MOST_MISSED ? { ...history, limit: PAGE } : { ...history, after: talk.to, limit: MOST_MISSED };
    if (!talk.hasEarlier) return null;
    if (talk.reach && talk.reach < talk.from) return { ...history, before: talk.from, limit: MOST_MISSED };
    return talk.earlier || talk.events.length < PAGE || talk.messages.length < FEW ? { ...history, before: talk.from, limit: PAGE } : null;
  }

  /** The request for a message that is answered and that we don't hold, or null. */
  answers(talk) {
    if (!talk.id) return null;
    for (const n of talk.wanted) {
      if (!talk.at(n)) {
        this.single = n;
        return { type: "history", conversation: talk.id, before: n + 1, limit: 1 };
      }
      talk.wanted.delete(n);
    }
    return null;
  }

  /** Tells the server how far we have read, unless it knows. */
  report(talk) {
    if (this.live && talk.id && talk.read > talk.reported) this.transmit({ type: "read", conversation: talk.id, up_to: talk.read });
  }

  reportAll() { for (const talk of this.talks.values()) this.report(talk); }

  post(m) {
    if (!this.connected || !this.outbox.has(m.clientId)) return;
    const { type, clientId, to, n, body, quote } = m, conversation = m.conversation ?? this.talks.get(to)?.id;
    if (type === "hide") return this.transmit({ type, conversation, n });
    this.transmit({ type, client_id: clientId, ...(conversation ? { conversation } : { to }), ...(type === "send" ? { quote } : { n }), body });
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
      case "hidden": this.hid(msg); break;
      case "read": this.moved(msg); break;
      case "presence": this.presence(msg); break;
      case "typing": this.startTyping(msg); break;
      case "account": this.account(msg.changed); break;
      case "error": this.refused(msg); break;
    }
    this.next();
    if (this.socket && (this.asked || this.outbox.size || this.asks.size)) this.expectReply();
    // Drawing after each conversation of a long list would only slow it down. A question to join comes alone.
    if (msg.type !== "conversation" || this.live) this.changed();
  }

  /** How a conversation stands. It can tell less than we know already, because events come meanwhile. */
  described({ id, kind, name, role, first, last, read, hides, members, invited = [], invited_by = "", size = 0, unread, newest }) {
    this.seen.add(id);
    if (kind !== "pair" && kind !== "group") {
      this.outdated = true;
      return;
    }
    if (this.answering?.conversation === id) this.answering = null;
    if (role === "none") return this.lose(id);
    const key = kind === "group" ? `group-${id}` : members.find((m) => m.user !== this.me)?.user ?? this.me;
    let talk = this.byId.get(id);
    if (talk && talk.key !== key) {
      // Whoever it was has deleted their account, and with it their name, which stands in what we hold.
      this.talks.delete(talk.key);
      talk.key = key;
      talk.empty();
      this.talks.set(key, talk);
    }
    talk ??= this.talk(key);
    this.byId.set(id, talk);
    const news = talk.events.filter((e) => e.n > last);
    // I hid something on another device while this one was away. No number tells which.
    if (talk.hides !== null && talk.hides !== hides) talk.empty();
    Object.assign(talk, { id, kind, name, role, first, hides, invited, invitedBy: invited_by, size, reported: read, last: Math.max(talk.last, last) });
    const knew = talk.members;
    talk.members = new Map(members.map(({ user, role, read }) => [user, { role, read: Math.max(knew.get(user)?.read ?? 0, read) }]));
    for (const { user, online } of members) if (online !== undefined) this.presence({ user, online });
    // It holds everything that came before it. What we knew may have been hidden on another device meanwhile.
    if (newest) talk.newest = this.mark(newest);
    // When it only begins or changes, there is nothing to count.
    if (unread !== undefined) talk.unread = unread + news.filter((e) => this.counts(e)).length;
    talk.read = Math.max(talk.read, read);
    this.recount(talk);
  }

  synced({ last, more }) {
    this.asked = null;
    this.listed = last;
    if (more) return;
    this.live = true;
    for (const { id, kind } of [...this.byId.values()]) if (kind === "group" && !this.seen.has(id)) this.lose(id);
    this.stale = this.again;
    this.again = false;
    if (this.stale) this.listed = 0;
    // What was read just before the last connection broke may not have reached the server.
    this.reportAll();
  }

  /** A stretch of a conversation. It continues what we hold, at one end or the other, or takes its place. */
  told({ conversation, first, last, events }) {
    const talk = this.byId.get(conversation), { before, after } = this.asked ?? {}, { single } = this;
    this.asked = null;
    this.single = 0;
    if (!talk) return;
    if (single) {
      talk.wanted.delete(single);
      talk.quoted.set(single, events[0]?.n === single ? this.mark(events[0]) : { n: single, missing: true });
      return this.catchUp(talk);
    }
    talk.earlier = false;
    if (!first) {
      // There is nothing more, whatever we were told before. Asking again wouldn't change that.
      if (before) talk.first = talk.from;
      else talk.last = talk.to;
      return;
    }
    // An element belongs to its message, which may have been here before it had a number.
    const next = events.map((e) => this.claim(talk, e));
    // We may have let go of what it continued. Between it and what we hold there can be numbers from when we were away
    // from a group, which the server leaves out.
    if (before) { if (before === talk.from) talk.events = [...next, ...talk.events]; }
    else if (talk.to && (after ?? first - 1) <= talk.to) talk.events.push(...next.filter((e) => e.n > talk.to));
    else if (after === undefined) {
      talk.empty();
      talk.events = next;
    }
    talk.last = Math.max(talk.last, last);
    if (talk.from <= talk.reach) talk.reach = 0;
    this.catchUp(talk);
  }

  /** What came at different times fits together again: a message can be older than an edit of it that we hold. */
  catchUp(talk) {
    for (const e of talk.events) if (e.target) this.change(talk, e);
    this.recount(talk);
  }

  happened({ conversation, event }) {
    const talk = this.byId.get(conversation);
    // The list hasn't come to it yet, and will count this.
    if (!talk) return;
    this.stopTyping(talk, event.by);
    this.add(talk, event);
  }

  stored({ client_id, conversation, n, created_at }) {
    if (this.asks.has(client_id)) return this.done(client_id, { conversation, n });
    const m = this.outbox.get(client_id);
    if (!m) return;
    this.settle(m);
    const talk = this.byId.get(conversation) ?? this.talk(m.to);
    if (!talk.id) this.begin(talk, conversation);
    if (m.type !== "send") return this.add(talk, { n, kind: m.type, by: this.me, at: created_at, body: m.body, target: m.n });
    // Already here, when the same message was sent twice and the first ack was lost.
    if (n <= talk.to) talk.waiting.splice(talk.waiting.indexOf(m), 1);
    else this.add(talk, Object.assign(m, { n, kind: "message", by: this.me, at: created_at }));
  }

  /** It is stored now, but the list hasn't come to it yet. */
  begin(talk, id) {
    talk.id = id;
    this.byId.set(id, talk);
  }

  /** The group is no concern of ours any more. */
  lose(id) {
    this.talks.delete(this.byId.get(id)?.key);
    this.byId.delete(id);
  }

  /** What came of a change of a group. */
  done(client_id, how) {
    this.asks.get(client_id).done(how);
    this.asks.delete(client_id);
  }

  /** Adds a new event. */
  add(talk, event) {
    if (event.n <= talk.to) return;
    this.mark(event);
    const follows = event.n === talk.to + 1 || !talk.to;
    // After a hole, one of mine waits with those that aren't stored, so that it doesn't vanish until the rest comes.
    if (follows) talk.events.push(this.claim(talk, event));
    else if (talk.key !== this.opened) {
      talk.empty();
      talk.events = [this.claim(talk, event)];
    }
    const isNew = event.n > talk.last;
    if (event.target) {
      const m = talk.at(event.target) ?? (talk.newest?.n === event.target ? talk.newest : null);
      // One less to read. If we don't know whose message it was, the server does. It stops counting at 100.
      if (isNew && event.kind === "delete" && event.target > talk.read && talk.unread > 0 && talk.unread < 100) {
        if (!m) this.relist();
        else if (this.counts(m)) talk.unread--;
      }
      this.change(talk, event);
    }
    if (isNew) {
      talk.last = event.n;
      if (this.counts(event) && event.n > talk.read) talk.unread++;
      // A group without messages shows what happened to it, and one that I come to shows that.
      const came = event.kind === "created" || (event.kind === "added" && event.user === this.me) || (event.kind === "joined" && event.mine);
      if (event.kind === "message" || came || (isChange(event) && talk.newest?.kind !== "message")) talk.newest = event;
    }
  }

  /** Does to a message what an edit or a deletion says, wherever we hold it. */
  change(talk, { n, kind, target, by, at, body }) {
    for (const m of [talk.at(target), talk.quoted.get(target), talk.newest?.n === target ? talk.newest : null]) {
      if (!m || m.missing || m.deleted) continue;
      if (kind === "delete") Object.assign(m, { deleted: by === m.by ? "author" : "admin", body: undefined, quote: undefined, edited: undefined, edited_at: undefined });
      // Without a text a later one took its place, or the message isn't for me to see.
      else if (kind === "edit" && body !== undefined && n > (m.edited ?? 0)) Object.assign(m, { body, edited: n, edited_at: at });
    }
    // The part that an answer on its way names was one of the old text.
    if (kind === "edit") for (const { type, conversation, quote } of this.outbox.values()) if (type === "send" && conversation === talk.id && quote?.n === target) quote.from = quote.to = 0;
  }

  /** I took a message out of my view, here or on another device. */
  hid({ conversation, n }) {
    for (const m of [...this.outbox.values()]) if (m.type === "hide" && m.conversation === conversation && m.n === n) this.settle(m);
    const talk = this.byId.get(conversation);
    if (!talk) return;
    if (talk.hides !== null && !talk.at(n)?.hidden) talk.hides++;
    for (const m of [talk.at(n), talk.quoted.get(n), talk.newest?.n === n ? talk.newest : null]) if (m) Object.assign(m, { hidden: true, body: undefined, quote: undefined });
    if (talk.newest?.n !== n) return;
    const before = talk.events.findLast((e) => e.kind === "message" && !e.hidden);
    if (before) talk.newest = before;
    else this.relist();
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
  counts(event) { return event.kind === "message" && event.by !== this.me && !event.deleted; }

  /** Something changed that only the server can tell. */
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
    if (this.asks.has(client_id)) {
      if (!again) return this.done(client_id, { code });
      setTimeout(() => { if (socket === this.socket && this.asks.has(client_id)) this.transmit(this.asks.get(client_id).message); }, RETRY_MS);
    } else if (m && again) setTimeout(() => {
      if (socket !== this.socket) return;
      // An older edit must not come after a newer one.
      if (m.type === "send" || this.changesOf(m).get(m.n) === m) this.post(m);
      else this.settle(m);
    }, RETRY_MS);
    else if (m?.quote && code === "no_such_message") {
      // What it answers was deleted while it was on its way. It can still be said.
      delete m.quote;
      this.saveOutbox();
      this.post(m);
    } else if (m) {
      this.settle(m);
      if (m.type === "send") m.failed = code;
      else this.unchanged(m, code);
    } else if (again) setTimeout(() => {
      if (socket !== this.socket) return;
      // It doesn't say which request failed. Asking twice does no harm.
      if (asked && asked === this.asked) this.transmit(asked);
      if (this.answering) this.transmit(this.answering);
      for (const m of this.outbox.values()) if (m.type === "hide") this.post(m);
      this.reportAll();
    }, RETRY_MS);
    // What we were asked to join has gone.
    else if (code === "no_such_conversation" && this.answering) {
      this.lose(this.answering.conversation);
      this.answering = null;
    }
    // There is nothing to hide any more.
    else for (const m of [...this.outbox.values()]) if (m.type === "hide") this.settle(m);
  }

  // Bookkeeping.

  /** `what` is `{ type, clientId, to, conversation?, n?, body?, quote? }`, where `to` is the key of the conversation. */
  queue(what) {
    const m = { type: "send", mine: true, at: Date.now(), ...what };
    this.outbox.set(m.clientId, m);
    if (m.type === "send") this.talk(m.to).waiting.push(m);
    else this.changesOf(m).set(m.n, m);
    return m;
  }

  settle(m) {
    this.outbox.delete(m.clientId);
    if (m.type !== "send" && this.changesOf(m).get(m.n) === m) this.changesOf(m).delete(m.n);
    this.saveOutbox();
  }

  changesOf(m) { return (this.byId.get(m.conversation) ?? this.talk(m.to)).changes; }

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
    save(sessionStorage, this.outboxKey(), [...this.outbox.values()].map(({ type, clientId, to, conversation, n, body, quote }) => ({ type, clientId, to, conversation, n, body, quote })));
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
