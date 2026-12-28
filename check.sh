#!/bin/sh
# Runs every check: the unit and model tests, the keys made in the browser, encrypted groups, then the
# protocol and the page against a real server.
#   ./check.sh
# Needs Blood, Node 22 and Chrome. It uses databases of its own and never touches chat.db.
set -eu
cd "$(dirname "$0")"
PATH="$HOME/.blood/bin:$PATH"
work=$(mktemp -d)
cleanup() {
  rm -r "${work:?}"
}
trap cleanup EXIT

# An old Node fails half way, and says so less clearly.
node -e 'process.exit(typeof WebSocket === "undefined" ? 1 : 0)' || { echo "This needs Node 22 or later, not $(node --version). With nvm: nvm use" >&2; exit 2; }

blood check
blood build
(blood test && blood lint src/*.blood) >"$work/unit" 2>&1 & unit=$!
(client-crypto/build.sh --check && node client-crypto/test.mjs) >"$work/keys" 2>&1 & keys=$!
# It would take every core, and tests in the unit part have 30 seconds each.
nice -n 19 client-crypto/mls/check.sh >"$work/groups" 2>&1 & groups=$!
node browser/run.mjs front >"$work/browser-front" 2>&1 & browser_front=$!
node browser/run.mjs account >"$work/browser-account" 2>&1 & browser_account=$!
node browser/run.mjs chat >"$work/browser" 2>&1 & browser=$!
node browser/run.mjs email >"$work/browser-email" 2>&1 & browser_email=$!
# The protocol in four parts, each against a server of its own: chat, a server with email, one without, and
# one that takes no new accounts.
conformance() {
  if [ "$1" = email ] || [ "$1" = closed ]; then
    SMTP_PORT=$(node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')
    GOOGLE_PORT=$(node -e 'const s = require("net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })')
    node -e 'import("./conformance/google.mjs").then((g) => process.stdout.write(g.SECRET))' >"$work/google-secret-$1"
    export SMTP_PORT MAIL_FROM=chat@example.com GOOGLE_PORT GOOGLE_ID=us.apps.example GOOGLE_SECRET_FILE="$work/google-secret-$1"
    if [ "$1" = closed ]; then export SIGNUPS=off; fi
  fi
  PORT=0 DATABASE="$work/$1.db" ./blood_chat >"$work/server-$1" 2>&1 & server=$!
  trap 'kill "$server" 2>/dev/null || :' EXIT
  until grep -q "listening on" "$work/server-$1"; do kill -0 "$server"; sleep 0.1; done
  node conformance/run.mjs "$(sed -n 's/.*http:/ws:/p' "$work/server-$1")/ws" "$2"
}
(conformance chat chat) >"$work/conformance" 2>&1 & conformance=$!
(conformance email email) >"$work/conformance-email" 2>&1 & conformance_email=$!
(conformance none email) >"$work/conformance-none" 2>&1 & conformance_none=$!
(conformance closed closed) >"$work/conformance-closed" 2>&1 & conformance_closed=$!

failed=0
wait "$unit" || failed=1
wait "$keys" || failed=1
wait "$groups" || failed=1
wait "$browser_front" || failed=1
wait "$browser_account" || failed=1
wait "$browser" || failed=1
wait "$browser_email" || failed=1
wait "$conformance" || failed=1
wait "$conformance_email" || failed=1
wait "$conformance_none" || failed=1
wait "$conformance_closed" || failed=1
for part in unit keys groups browser-front browser-account browser browser-email conformance conformance-email conformance-none conformance-closed server-chat server-email server-none server-closed; do echo "== $part"; cat "$work/$part"; done
exit "$failed"
