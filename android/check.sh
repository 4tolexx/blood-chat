#!/bin/sh
# Runs every check of the Android app: the tests of its core, lint, the tests on Android, and the whole
# app used from outside.
#   ./check.sh          on the newest Android and the oldest we support, side by side
#   ./check.sh 31       on one of them: 37 is Android 17, 31 is Android 12
# Needs Blood, Node 22, Rust and the Android SDK. It starts a server of its own and never touches chat.db.
# It uses running emulators or starts them, and stops only what it started. The app is installed there from
# scratch, so whoever was logged in there isn't afterwards.
set -eu
cd "$(dirname "$0")"
[ $# -gt 0 ] || set -- 37 31
for api; do case "$api" in 37 | 31) ;; *) echo "Only 37 and 31 are set up." >&2; exit 2 ;; esac; done
port() { case "$1" in 37) echo 5556 ;; 31) echo 5558 ;; esac; }
PATH="$HOME/.blood/bin:$PATH"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
adb="$ANDROID_HOME/platform-tools/adb"

missing() { echo "$1" >&2; exit 2; }
[ -x "$adb" ] || missing "There is no Android SDK in $ANDROID_HOME. README.md says what to install, and ANDROID_HOME can name another place."
[ -x "$ANDROID_HOME/emulator/emulator" ] || missing "The SDK in $ANDROID_HOME has no emulator. README.md says what to install."
command -v java >/dev/null || missing "This needs Java 17 or later."
command -v cargo >/dev/null || missing "This needs Rust, for the code that turns a password into a key."
command -v blood >/dev/null || missing "This needs Blood, for the server."
node -e 'process.exit(typeof WebSocket === "undefined" ? 1 : 0)' || missing "This needs Node 22 or later. With nvm: nvm use"

work=$(mktemp -d)
ours=
running=
for api; do [ "$("$adb" -s "emulator-$(port "$api")" get-state 2>/dev/null || :)" = device ] || ours="$ours $(port "$api")"; done
cleanup() {
  for one in $running $(cat "$work"/*.server 2>/dev/null || :); do kill "$one" 2>/dev/null || :; done
  for one in $ours; do "$adb" -s "emulator-$one" emu kill >/dev/null 2>&1 || :; done
  rm -r "${work:?}"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

(cd .. && blood build)
# While the emulators start, there is time for everything that doesn't need them.
./gradlew --console=plain -q :core:test :app:lint :app:assembleDebug :app:assembleDebugAndroidTest >"$work/build" 2>&1 & building=$!
running=$building
for api; do ./emulator.sh "$api"; done
if ! wait "$building"; then cat "$work/build"; exit 1; fi
running=
echo "== core, lint and build passed"

# Everything on one Android, with a server of its own.
on() {
  api=$1 serial=emulator-$(port "$1") db=$work/$1.db
  (cd .. && exec env PORT=0 DATABASE="$db" ./blood_chat) >"$work/$api.log" 2>&1 & server=$!
  echo "$server" >"$work/$api.server"
  until grep -q "listening on" "$work/$api.log"; do kill -0 "$server" || return 1; sleep 0.1; done
  there=$(sed -n 's/.*listening on http:.*:\([0-9]*\).*/\1/p' "$work/$api.log")
  # And one that sends email, with a door to the links it sent.
  (cd .. && exec node android/email-server.mjs "$work/$api-email.db") >"$work/$api-email.log" 2>&1 & emailing=$!
  echo "$emailing" >"$work/$api-email.server"
  until grep -qE '^[0-9]+ [0-9]+$' "$work/$api-email.log"; do kill -0 "$emailing" || return 1; sleep 0.1; done
  read -r email links <<EOF
$(grep -E '^[0-9]+ [0-9]+$' "$work/$api-email.log")
EOF
  "$adb" -s "$serial" uninstall dev.bloodchat.app >/dev/null 2>&1 || :
  "$adb" -s "$serial" install -r -t app/build/outputs/apk/debug/app-debug.apk >/dev/null || return 1
  "$adb" -s "$serial" install -r -t app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk >/dev/null || return 1
  "$adb" -s "$serial" reverse tcp:3000 "tcp:$there" >/dev/null || return 1
  "$adb" -s "$serial" reverse tcp:3001 "tcp:$email" >/dev/null || return 1
  "$adb" -s "$serial" reverse tcp:3002 "tcp:$links" >/dev/null || return 1
  # Its pictures are for people: see shots.sh.
  "$adb" -s "$serial" shell am instrument -w -e notClass bloodchat.ShotsTest dev.bloodchat.app.test/bloodchat.TestRunner || return 1
  # The command itself succeeds whatever the tests say, so the caller looks for "OK (".
  echo "== the whole"
  node whole.mjs "$serial" && echo "== passed"
}
for api; do on "$api" >"$work/$api.out" 2>&1 & running="$running $!"; done
wait
failed=
for api; do
  echo "== on Android API $api"
  cat "$work/$api.out"
  { grep -q "^OK (" "$work/$api.out" && grep -q "^== passed$" "$work/$api.out"; } || failed="$failed $api"
done
[ -z "$failed" ] || { echo "Failed on:$failed" >&2; exit 1; }
