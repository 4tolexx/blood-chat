// The official MLS test vectors for someone who listens to a group, in a build like the page's.
//   node client-crypto/mls/vectors.mjs
// They are fetched once from the working group's repository, at a commit that is written down here, and kept
// in `target`. The build has one feature more, because private keys have to be put in from outside.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const COMMIT = "66e31c51", FROM = `https://raw.githubusercontent.com/mlswg/mls-implementations/${COMMIT}/test-vectors/`;
// SHA-256 of the file, how many vectors use our ciphersuite, and how many changes are in them.
const FILES = {
  "passive-client-welcome.json": ["92ebb04b67b1aca4290965ae363650921842ceebe275bd79a2733414078d849c", 8, 0],
  "passive-client-handling-commit.json": ["b24949fdf857bf79d511f57504a8bdc7ce3247eb199684745e439c11b1a1da21", 13, 26],
  "passive-client-random.json": ["0095d863e9d316872e237fc708debcd20ba2687ee905a3e831f97dd3e578d3c1", 1, 200],
};
const here = import.meta.dirname, kept = join(here, "target/vectors");
mkdirSync(kept, { recursive: true });
for (const [name, [sha]] of Object.entries(FILES)) {
  const file = join(kept, name);
  if (!existsSync(file)) {
    let answer;
    try { answer = await fetch(FROM + name); } catch { console.log("skipped: the test vectors can't be fetched without a network"); process.exit(0); }
    if (!answer.ok) throw new Error(`${name}: ${answer.status}`);
    writeFileSync(file, Buffer.from(await answer.arrayBuffer()));
  }
  const have = createHash("sha256").update(readFileSync(file)).digest("hex");
  if (have !== sha) { console.error(`${file} isn't the file it should be: ${have}`); process.exit(1); }
}
const run = (command, ...args) => execFileSync(command, args, { cwd: here, stdio: ["ignore", "ignore", "inherit"] });
run("cargo", "build", "--quiet", "--locked", "--release", "--features", "vectors", "--target", "wasm32-unknown-unknown", "--target-dir", "target/with-vectors");
run("wasm-bindgen", "--target", "experimental-nodejs-module", "--no-typescript", "--out-name", "mls", "--out-dir", "target/with-vectors/node", "target/with-vectors/wasm32-unknown-unknown/release/mls.wasm");
writeFileSync(join(here, "target/with-vectors/node/package.json"), '{"type":"module"}');
const { passive } = await import("./target/with-vectors/node/mls.js");
for (const [name, [, vectors, changes]] of Object.entries(FILES)) {
  const [n, m] = passive(readFileSync(join(kept, name), "utf8"));
  if (n !== vectors || m !== changes) { console.error(`${name}: ${n} vectors and ${m} changes, not ${vectors} and ${changes}`); process.exit(1); }
  console.log(`ok    ${name}: ${n} vectors with ${m} changes`);
}
