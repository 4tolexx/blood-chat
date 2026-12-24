#!/bin/sh
# Runs every check of the Android app: the tests of its core, lint, the tests on Android, and the whole
# app used from outside.
#   ./check.sh          on a current Android
#   ./check.sh 26       on the oldest we support
# Needs Blood, Node 22, Rust and the Android SDK. It starts a server of its own and never touches chat.db.
# It uses a running emulator or starts one, and stops only what it started. The app is installed there from
# scratch, so whoever was logged in on that emulator isn't afterwards.
set -eu
cd "$(dirname "$0")"
api=${1:-36}
case "$api" in 36) serial=emulator-5556 ;; 26) serial=emulator-5558 ;; *) echo "Only 36 and 26 are set up." >&2; exit 2 ;; esac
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
server=
ours=
building=
[ "$("$adb" -s "$serial" get-state 2>/dev/null || :)" = device ] || ours=yes
cleanup() {
  [ -z "$building" ] || kill "$building" 2>/dev/null || :
  [ -z "$server" ] || kill "$server" 2>/dev/null || :
  [ -z "$ours" ] || "$adb" -s "$serial" emu kill >/dev/null 2>&1 || :
  rm -r "${work:?}"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

(cd .. && blood build)
# While the emulator starts, there is time for everything that doesn't need it.
./gradlew --console=plain -q :core:test :app:lint :app:assembleDebug :app:assembleDebugAndroidTest >"$work/build" 2>&1 & building=$!
./emulator.sh "$api"
if ! wait "$building"; then building=; cat "$work/build"; exit 1; fi
building=
echo "== core, lint and build passed"

(cd .. && exec env PORT=0 DATABASE="$work/chat.db" ./blood_chat) >"$work/server" 2>&1 & server=$!
until grep -q "listening on" "$work/server"; do kill -0 "$server"; sleep 0.1; done
port=$(sed -n 's/.*listening on http:.*:\([0-9]*\).*/\1/p' "$work/server")
"$adb" -s "$serial" uninstall dev.bloodchat.app >/dev/null 2>&1 || :
"$adb" -s "$serial" install -r -t app/build/outputs/apk/debug/app-debug.apk >/dev/null
"$adb" -s "$serial" install -r -t app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk >/dev/null
"$adb" -s "$serial" reverse tcp:3000 "tcp:$port" >/dev/null
# Its pictures are for people: see shots.sh.
"$adb" -s "$serial" shell am instrument -w -e notClass bloodchat.ShotsTest dev.bloodchat.app.test/bloodchat.TestRunner >"$work/android"
echo "== on Android $api"
cat "$work/android"
# The command itself succeeds whatever the tests say.
grep -q "^OK (" "$work/android" || exit 1

echo "== the whole"
node whole.mjs "$serial"
