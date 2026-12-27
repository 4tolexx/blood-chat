// What several parts of the page draw with. Knows nothing about accounts or messages.

export const calm = matchMedia("(prefers-reduced-motion: reduce)");

export function el(tag, props, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/** Makes `nodes` the children of a list, and touches only what isn't in its place yet. */
export function arrange(list, nodes) {
  const wanted = new Set(nodes);
  for (const old of [...list.children]) if (!wanted.has(old)) old.remove();
  nodes.forEach((node, i) => { if (list.children[i] !== node) list.insertBefore(node, list.children[i] ?? null); });
}

const NS = "http://www.w3.org/2000/svg";
function shape(tag, attributes, parent) {
  const node = document.createElementNS(NS, tag);
  for (const name in attributes) node.setAttribute(name, attributes[name]);
  parent?.append(node);
  return node;
}

/** One of the icons that stand at the top of the page. */
export function icon(name) {
  const svg = shape("svg", { class: "icon", "aria-hidden": "true" });
  shape("use", { href: `#i-${name}` }, svg);
  return svg;
}

// People.

/** What the server calls whoever deleted their account. No username has a hyphen. */
export const isGone = (name) => /^deleted-[0-9]+$/.test(name);
export const nameFor = (name) => (isGone(name) ? "Deleted account" : name);

/** What a group is called in the address and in the page. No username has a hyphen. */
export const isGroup = (key) => /^group-[0-9]+$/.test(key);

const TINTS = ["amber", "green", "teal", "violet", "olive", "sand"];
/** A circle with the initial of a person, whose colour comes from the name, so that it is the same everywhere. A group
    has two people in it, so that it can't be taken for one of its own name. */
export function face(name, online = false) {
  const tint = isGone(name) ? "grey" : TINTS[[...name].reduce((sum, letter) => sum + letter.codePointAt(0), 0) % TINTS.length];
  return el("span", { className: `face ${tint}${online ? " online-now" : ""}`, ariaHidden: "true" }, isGroup(name) ? icon("people") : isGone(name) ? "" : name[0]);
}

/** Shows words in a place that can be below what is seen on a small screen. */
export function say(id, words) {
  const place = document.getElementById(id);
  place.textContent = words;
  place.scrollIntoView({ block: "nearest" });
}

/** Moves something, and is done when that ends or is cut short. */
export function move(node, frames, how) {
  return calm.matches ? Promise.resolve() : node.animate(frames, how).finished.catch(() => {});
}

/** A message comes in from its side, or rises from the field that it was written in. */
export const rise = (px) => [[{ transform: `translate(-1.5rem, ${px}px) scale(.94)`, opacity: .3 }, { transform: "none", opacity: 1 }], { duration: 380, easing: "cubic-bezier(.2, .9, .3, 1.1)" }];
export const slide = (mine) => [[{ transform: `translateX(${mine ? "" : "-"}1.2rem) scale(.9)`, opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 300, easing: "cubic-bezier(.2, .9, .3, 1.1)" }];
/** The plane leaves, and the next one comes in. */
export const fly = [[{ transform: "none" }, { transform: "translate(2.4rem, -.5rem)", offset: .45 }, { transform: "translate(-2.4rem, .3rem)", offset: .46 }, { transform: "none" }], { duration: 480, easing: "ease-in-out" }];
/** A tick turns into two. */
export const settle = [[{ scale: .6, opacity: .3 }, { scale: 1.15, offset: .6 }, { scale: 1, opacity: 1 }], { duration: 260 }];

// The vessels: red on the way out, blue on the way back, and one turns into the other in the bend.

export const LINES = 7;
/** Puts the lines into an SVG, for the caller to say where they run. `turn` places the change of colour. */
export function vessels(svg) {
  const id = `turn-${svg.id}`, gradient = shape("linearGradient", { id, gradientUnits: "userSpaceOnUse" }, svg);
  shape("stop", { class: "artery", offset: 0 }, gradient);
  shape("stop", { class: "vein", offset: 1 }, gradient);
  // With a length of 1 each, however long they are drawn, so that they can grow at one pace.
  const path = (kind) => shape("path", { class: kind, pathLength: 1 }, svg);
  const lines = Array.from({ length: LINES }, () => {
    const [go, come, bend] = ["go", "come", "bend"].map((kind) => path(`vessel ${kind}`));
    bend.style.stroke = `url(#${id})`;
    return { go, come, bend, pulse: path("pulse") };
  });
  return { lines, turn: (ends) => { for (const name in ends) gradient.setAttribute(name, ends[name]); } };
}

// Times.

export const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const day = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long" });
export const longDate = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "long", year: "numeric" });
const shortDay = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

export function dayOf(at) { return new Date(at).toDateString(); }

export function longDay(at) {
  if (dayOf(at) === dayOf(Date.now())) return "Today";
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  return dayOf(at) === yesterday.toDateString() ? "Yesterday" : day.format(at);
}

export function shortTime(at) { return (dayOf(at) === dayOf(Date.now()) ? clock : shortDay).format(at); }
