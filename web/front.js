// What people see without a login: the front page, and the form that takes its place. Knows nothing about accounts.
const $ = (id) => document.getElementById(id);
const calm = matchMedia("(prefers-reduced-motion: reduce)");
/** The lines run beside the card on a wide screen, and below it on a narrow one: the width in front.css. */
const narrow = matchMedia("(max-width: 56rem)");

// The vessels: red on the way out, blue on the way back, and one turns into the other in the bend.

const LINES = 7;
const NS = "http://www.w3.org/2000/svg";
function shape(tag, attributes, parent) {
  const node = document.createElementNS(NS, tag);
  for (const name in attributes) node.setAttribute(name, attributes[name]);
  parent.append(node);
  return node;
}

const turn = shape("linearGradient", { id: "turn", gradientUnits: "userSpaceOnUse" }, $("loop"));
shape("stop", { class: "artery", offset: 0 }, turn);
shape("stop", { class: "vein", offset: 1 }, turn);
/** With a length of 1 each, however long they are drawn, so that they can grow at one pace. */
const vessels = Array.from({ length: LINES }, () => {
  const [go, come, bend] = ["go", "come", "bend"].map((kind) => shape("path", { class: `vessel ${kind}`, pathLength: 1 }, $("loop")));
  return { go, come, bend, pulse: shape("path", { class: "pulse", pathLength: 1 }, $("loop")) };
});

/** Leads the lines out of the card and back to it, wherever it stands. */
function draw() {
  const hero = $("hero").getBoundingClientRect(), box = $("box").getBoundingClientRect();
  if (!hero.width) return;
  const W = hero.width, H = hero.height, right = box.right - hero.left, left = box.left - hero.left, top = box.top - hero.top, bottom = box.bottom - hero.top;
  vessels.forEach(({ go, come, bend, pulse }, i) => {
    const follow = () => pulse.setAttribute("d", [go, bend, come].map((p) => p.getAttribute("d")).join(""));
    if (narrow.matches) {
      const r = right - 30 - i * 15, l = left + 30 + i * 15, y = bottom - 6, low = H - 66 - i * 20, c = y + 14 + (low - y - 14) / .75;
      go.setAttribute("d", `M${r} ${y}V${y + 16}`);
      bend.setAttribute("d", `M${r} ${y + 14}C${r} ${c} ${l} ${c} ${l} ${y + 14}`);
      come.setAttribute("d", `M${l} ${y + 16}V${y}`);
      return follow();
    }
    const first = 100, last = H - 48, gap = Math.min(46, ((last - first) / 2 - 46) / LINES), t = first + i * gap, b = last - i * gap;
    const out = top + 40 + i * 13, back = bottom - 40 - i * 13, x = right - 6, sweep = Math.min(260, (W - right) * .34);
    const flat = right + sweep + 40, end = W - 34 - i * gap, turns = Math.max(flat + 10, end - (b - t) * .36), c = turns + (end - turns) / .75;
    go.setAttribute("d", `M${x} ${out}H${right + 30}C${right + sweep * .6} ${out} ${right + sweep * .55} ${t} ${flat} ${t}H${turns + 2}`);
    bend.setAttribute("d", `M${turns} ${t}C${c} ${t} ${c} ${b} ${turns} ${b}`);
    come.setAttribute("d", `M${turns + 2} ${b}H${flat}C${right + sweep * .55} ${b} ${right + sweep * .6} ${back} ${right + 30} ${back}H${x}`);
    follow();
  });
  const middle = (100 + H - 48) / 2;
  const ends = narrow.matches ? { x1: W / 2 + 60, x2: W / 2 - 60, y1: 0, y2: 0 } : { x1: 0, x2: 0, y1: middle - 95, y2: middle + 95 };
  for (const name in ends) turn.setAttribute(name, ends[name]);
}
const sizes = new ResizeObserver(draw);
for (const id of ["hero", "box"]) sizes.observe($(id));
// The heading is another height in the typeface that has just arrived, which moves the card.
document.fonts.ready.then(draw);

function grow(path, delay, duration, easing) {
  path.style.strokeDasharray = 1;
  const done = () => { path.style.strokeDasharray = ""; };
  path.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], { delay, duration, easing, fill: "backwards" }).finished.then(done, done);
}

/** The front page moves by itself once, when it opens. */
let opened = false;
async function openOnce() {
  if (opened) return;
  opened = true;
  if (!calm.matches) growAll();
  await wait(calm.matches ? 0 : 1700);
  toAda("Is this thing on?", "It is. Now you.");
}
function growAll() {
  vessels.forEach(({ go, bend, come }, i) => {
    grow(go, i * 45, 480, "ease-in");
    grow(bend, i * 45 + 470, 520, "linear");
    grow(come, i * 45 + 980, 480, "ease-out");
  });
}

/** One beat runs out along the red lines and comes back along the blue ones. */
const beat = () => Promise.all(vessels.map(({ pulse }, i) => move(pulse, [{ strokeDashoffset: .07, opacity: 1 }, { strokeDashoffset: -1, opacity: 1 }], { duration: 1500, delay: i * 45, easing: "cubic-bezier(.45, .05, .35, 1)" })));

// What there is to try. Nothing of it goes to the server.

/** Ends when the front page is left: then whatever was going on is done at once. */
let here = new AbortController();
const wait = (ms) => new Promise((done) => {
  if (here.signal.aborted) return done();
  const { signal } = here, timer = setTimeout(done, ms);
  signal.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true });
});
/** Moves something, and is done when that ends or is cut short. */
function move(node, frames, how) {
  if (calm.matches || here.signal.aborted) return Promise.resolve();
  return node.animate(frames, how).finished.catch(() => {});
}

/** Rounds the corners where a run of messages by one person begins and ends. */
function round(list) {
  const all = [...list.children], side = (li) => li?.classList.contains("out");
  all.forEach((li, i) => {
    li.classList.toggle("starts", i === 0 || side(all[i - 1]) !== side(li));
    li.classList.toggle("ends", i === all.length - 1 || side(all[i + 1]) !== side(li));
  });
}
const KEPT = 20;
/** Adds a message. With `from`, it leaves from the field or button it was written with. */
function put(list, kind, text, from) {
  const li = document.createElement("li");
  li.className = kind;
  li.textContent = text;
  list.append(li);
  if (list.children.length > KEPT) list.firstElementChild.remove();
  round(list);
  list.scrollTop = list.scrollHeight;
  const rise = from && from.getBoundingClientRect().top - li.getBoundingClientRect().top;
  move(li, from ? [{ transform: `translate(-1.5rem, ${rise}px) scale(.94)`, opacity: .3 }, { transform: "none", opacity: 1 }]
    : [{ transform: "translateX(-1.2rem) scale(.9)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: from ? 380 : 300, easing: "cubic-bezier(.2, .9, .3, 1.1)" });
  return li;
}
/** An outline fills in once the message is sent. */
const arrives = (li) => wait(260).then(() => li.classList.remove("waiting"));

const LINES_OF_ADA = ["Got it. That went all the way round.", "Your turn again.", "Red out, blue back. Every time.", "I only know a few sentences, but I’m quick."];
let said = 0;
function answerTo(text) {
  if (/^(hi|hey|hello|good (morning|evening|afternoon))\b/i.test(text)) return "Hello! Watch the lines when you write.";
  if (text.endsWith("?")) return "Good question. Ask me when I’m real.";
  return LINES_OF_ADA[said++ % LINES_OF_ADA.length];
}

let answering = Promise.resolve(), unanswered = 0;
/** Writes to ada, who answers one message after the other, and faster when more are waiting. */
function toAda(text, answer, from) {
  const mine = put($("talk0"), "out waiting", text, from);
  arrives(mine);
  unanswered++;
  answering = answering.then(async () => {
    const pulse = beat();
    if (unanswered === 1) await (calm.matches ? wait(300) : pulse);
    const writing = put($("talk0"), "in writing", "");
    writing.ariaHidden = "true";
    writing.append(document.createElement("i"));
    // Like a heart: strong, weak, rest.
    move(writing.firstChild, [{ transform: "scale(.7)" }, { transform: "scale(1.3)", offset: .14 }, { transform: "scale(.8)", offset: .28 }, { transform: "scale(1.08)", offset: .4 }, { transform: "scale(.7)", offset: .6 }, { transform: "scale(.7)" }], { duration: 1050, iterations: Infinity, easing: "ease-in-out" });
    $("ada").textContent = "Writing…";
    await wait(unanswered === 1 ? 1100 : 500);
    writing.remove();
    $("ada").textContent = "Online";
    put($("talk0"), "in", answer);
    unanswered--;
  });
}
const send = $("to-ada").querySelector("button");
$("line").oninput = () => { send.disabled = !$("line").value.trim(); };
$("to-ada").onsubmit = (e) => {
  e.preventDefault();
  const text = $("line").value.trim();
  if (!text) return;
  $("line").value = "";
  send.disabled = true;
  $("line").focus();
  // The plane leaves, and the next one comes in.
  move(send.firstElementChild, [{ transform: "none" }, { transform: "translate(2.4rem, -.5rem)", offset: .45 }, { transform: "translate(-2.4rem, .3rem)", offset: .46 }, { transform: "none" }], { duration: 480, easing: "ease-in-out" });
  toAda(text, answerTo(text), $("line"));
};

const away = $("away").querySelector("ol");
const FROM_THE_BUS = ["Seat by the window!", "No signal in this tunnel", "Home in ten minutes"];
let connected = true, written = 0;
$("more").onclick = () => {
  if (away.children.length > 3) away.firstElementChild.remove();
  const li = put(away, "out waiting", FROM_THE_BUS[written++ % FROM_THE_BUS.length], $("more"));
  if (connected) arrives(li);
};
$("cut").onclick = async () => {
  connected = !connected;
  $("offline").hidden = connected;
  $("cut").querySelector("span").textContent = connected ? "Cut the connection" : "Connect again";
  $("cut").querySelector("use").setAttribute("href", connected ? "#i-no-signal" : "#i-signal");
  for (const li of away.querySelectorAll(".waiting")) if (connected) await arrives(li);
};

const five = $("five").querySelector("ol");
const FROM_A_STRANGER = ["At the market, remember?", "Anyway, write back!"];
$("again").onclick = () => {
  put(five, "in", FROM_A_STRANGER.shift());
  $("tries").textContent = FROM_A_STRANGER.length ? "1 message left" : "They have to wait for you";
  $("again").disabled = !FROM_A_STRANGER.length;
};
$("answer").onclick = () => {
  put(five, "out", "Oh, hello! I remember.", $("answer"));
  $("tries").textContent = "You can both write freely";
  $("again").disabled = $("answer").disabled = true;
};

for (const button of $("where").querySelectorAll("button")) button.onclick = async () => {
  const line = button.closest("li");
  await move(line, [{ opacity: 1 }, { opacity: 0, transform: "translateX(1.5rem)" }], { duration: 220, easing: "ease-in" });
  line.remove();
};

// The two states.

let state = null;
/** Ends what goes on at the front page, which can't be seen any more. */
function leave() {
  here.abort();
  for (const part of ["loop", "try", "does"]) for (const a of $(part).getAnimations({ subtree: true })) a.cancel();
}
/** Makes room for the chat. */
export function hide() {
  state = null;
  $("door").hidden = true;
  leave();
}
/** Shows the "front" page or the "form", and is done once it can be seen. One grows into the other where the browser can do that. */
export async function show(wanted) {
  const change = () => {
    // The browser can begin a moment later, and by then something else may be wanted, such as the chat.
    if (state !== wanted) return;
    $("door").hidden = false;
    $("door").classList.toggle("form", wanted === "form");
    draw();
    if (wanted === "form") return leave();
    here = new AbortController();
    // What went on without being seen has to be seen now.
    for (const list of document.querySelectorAll("#door .lines")) list.scrollTop = list.scrollHeight;
    openOnce();
  };
  const moves = state !== null && state !== wanted && !$("door").hidden && !calm.matches && document.visibilityState === "visible" && document.startViewTransition;
  if (state !== wanted) scrollTo(0, 0);
  state = wanted;
  if (!moves) return change();
  const transition = document.startViewTransition(change);
  // Another one that begins soon after ends this one early, which is no fault.
  for (const end of [transition.ready, transition.finished]) end.catch(() => {});
  await transition.updateCallbackDone;
}
