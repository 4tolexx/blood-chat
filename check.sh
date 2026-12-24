#!/bin/sh
# Runs every check: the unit and model tests, the keys made in the browser, then the protocol and the
# page against a real server.
#   ./check.sh
# Needs Blood, Node 22 and Chrome. It uses databases of its own and never touches chat.db.
set -eu
cd "$(dirname "$0")"
PATH="$HOME/.blood/bin:$PATH"
work=$(mktemp -d)
server=
cleanup() {
  [ -z "$server" ] || kill "$server" 2>/dev/null || :
  rm -r "${work:?}"
}
trap cleanup EXIT

# An old Node fails half way, and says so less clearly.
node -e 'process.exit(typeof WebSocket === "undefined" ? 1 : 0)' || { echo "This needs Node 22 or later, not $(node --version). With nvm: nvm use" >&2; exit 2; }

blood check
blood build
(blood test && blood lint src/*.blood) >"$work/unit" 2>&1 & unit=$!
(client-crypto/build.sh --check && node client-crypto/test.mjs) >"$work/keys" 2>&1 & keys=$!
node browser/run.mjs >"$work/browser" 2>&1 & browser=$!
PORT=0 DATABASE="$work/chat.db" ./blood_chat >"$work/server" 2>&1 & server=$!
until grep -q "listening on" "$work/server"; do kill -0 "$server"; sleep 0.1; done
address=$(sed -n 's/.*http:/ws:/p' "$work/server")
node conformance/run.mjs "$address/ws" >"$work/conformance" 2>&1 & conformance=$!

failed=0
wait "$unit" || failed=1
wait "$keys" || failed=1
wait "$browser" || failed=1
wait "$conformance" || failed=1
for part in unit keys browser conformance server; do echo "== $part"; cat "$work/$part"; done
exit "$failed"
