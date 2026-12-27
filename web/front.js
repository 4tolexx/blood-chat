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
  return { go, come, bend };
});

/** Leads the lines out of the card and back to it, wherever it stands. */
function draw() {
  const hero = $("hero").getBoundingClientRect(), box = $("box").getBoundingClientRect();
  if (!hero.width) return;
  const W = hero.width, H = hero.height, right = box.right - hero.left, left = box.left - hero.left, top = box.top - hero.top, bottom = box.bottom - hero.top;
  vessels.forEach(({ go, come, bend }, i) => {
    if (narrow.matches) {
      const r = right - 30 - i * 15, l = left + 30 + i * 15, y = bottom - 6, low = H - 66 - i * 20, c = y + 14 + (low - y - 14) / .75;
      go.setAttribute("d", `M${r} ${y}V${y + 16}`);
      bend.setAttribute("d", `M${r} ${y + 14}C${r} ${c} ${l} ${c} ${l} ${y + 14}`);
      come.setAttribute("d", `M${l} ${y + 16}V${y}`);
      return;
    }
    const first = 100, last = H - 48, gap = Math.min(46, ((last - first) / 2 - 46) / LINES), t = first + i * gap, b = last - i * gap;
    const out = top + 40 + i * 13, back = bottom - 40 - i * 13, x = right - 6, sweep = Math.min(260, (W - right) * .34);
    const flat = right + sweep + 40, end = W - 34 - i * gap, turns = Math.max(flat + 10, end - (b - t) * .36), c = turns + (end - turns) / .75;
    go.setAttribute("d", `M${x} ${out}H${right + 30}C${right + sweep * .6} ${out} ${right + sweep * .55} ${t} ${flat} ${t}H${turns + 2}`);
    bend.setAttribute("d", `M${turns} ${t}C${c} ${t} ${c} ${b} ${turns} ${b}`);
    come.setAttribute("d", `M${turns + 2} ${b}H${flat}C${right + sweep * .55} ${b} ${right + sweep * .6} ${back} ${right + 30} ${back}H${x}`);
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
let grown = false;
function growOnce() {
  if (grown || calm.matches) return;
  grown = true;
  vessels.forEach(({ go, bend, come }, i) => {
    grow(go, i * 45, 480, "ease-in");
    grow(bend, i * 45 + 470, 520, "linear");
    grow(come, i * 45 + 980, 480, "ease-out");
  });
}

// The two states.

let state = null;
/** Shows the "front" page or the "form", and is done once it can be seen. One grows into the other where the browser can do that. */
export async function show(wanted) {
  const change = () => {
    $("door").hidden = false;
    $("door").classList.toggle("form", wanted === "form");
    draw();
    if (wanted === "front") growOnce();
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
