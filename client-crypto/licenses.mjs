// Writes web/wasm-licenses.txt: the libraries inside web/argon2id.wasm and web/mls.wasm, and their licenses.
//   node client-crypto/licenses.mjs
// Run it after changing a library. It needs Rust, and a network for libraries that come without their text.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const here = import.meta.dirname;
const TARGET = "wasm32-unknown-unknown";
const cargo = (...args) => execFileSync("cargo", args, { encoding: "utf8", maxBuffer: 1e9 });

const libraries = new Map();
for (const manifest of [join(here, "Cargo.toml"), join(here, "mls/Cargo.toml")]) {
  const about = new Map(JSON.parse(cargo("metadata", "--locked", "--format-version", "1", "--filter-platform", TARGET, "--manifest-path", manifest))
    .packages.map((p) => [`${p.name} ${p.version}`, p]));
  const inside = cargo("tree", "--locked", "--manifest-path", manifest, "--target", TARGET, "-e", "normal,no-proc-macro", "--prefix", "none", "-f", "{p}");
  for (const line of inside.split("\n").filter(Boolean)) {
    const [name, version] = line.split(" ");
    const found = about.get(`${name} ${version.slice(1)}`);
    if (found.source) libraries.set(`${name} ${found.version}`, found);
  }
}

async function fetched(url) {
  const answer = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!answer.ok) throw new Error(`${url}: HTTP ${answer.status}`);
  return answer.text();
}

// Where there is a choice, MIT: it is the shortest.
async function text(library) {
  // These stand in a repository whose own license is another one.
  if (library.license === "MPL-2.0") return fetched("https://www.mozilla.org/media/MPL/2.0/index.txt");
  const folder = dirname(library.manifest_path);
  const read = (file) => readFileSync(join(folder, file), "utf8");
  const files = readdirSync(folder).filter((f) => /^(licen[cs]e|copying)/i.test(f)).sort();
  const file = files.find((f) => /mit/i.test(f)) ?? files[0];
  const also = library.license.includes("Unicode") ? files.filter((f) => /unicode/i.test(f)) : [];
  if (file) return [file, ...also].map(read).join("\n\n");
  const commit = JSON.parse(read(".cargo_vcs_info.json")).git.sha1;
  const [owner, repository] = new URL(library.repository).pathname.split("/").slice(1);
  return fetched(`https://raw.githubusercontent.com/${owner}/${repository}/${commit}/LICENSE`);
}

const texts = new Map();
const add = (name, found) => {
  const clean = found.replaceAll("\r\n", "\n").replace(/[ \t]+$/gm, "").replace(/^\n+|\s+$/g, "");
  texts.set(clean, [...(texts.get(clean) ?? []), name]);
};
const sorted = [...libraries].sort(([a], [b]) => (a < b ? -1 : 1));
const found = await Promise.all(sorted.map(([, library]) => text(library)));
sorted.forEach(([name, library], i) => add(`${name} (${library.license})`, found[i]));
const rust = execFileSync("rustc", ["--version"], { encoding: "utf8" }).split(" ")[1];
add(`Rust's standard library ${rust} (MIT OR Apache-2.0)`, await fetched(`https://raw.githubusercontent.com/rust-lang/rust/${rust}/LICENSE-MIT`));

const line = "-".repeat(80);
writeFileSync(join(here, "../web/wasm-licenses.txt"), `argon2id.wasm and mls.wasm are built from the source in client-crypto/ and contain the libraries below.
None of them was changed. The source of each is at https://crates.io/crates/NAME/VERSION, also of those
under the Mozilla Public License.
${[...texts].map(([text, names]) => `\n${line}\n${names.join("\n")}\n${line}\n\n${text}\n`).join("")}`);
console.log(`${sorted.length} libraries and Rust's own, ${texts.size} texts`);
