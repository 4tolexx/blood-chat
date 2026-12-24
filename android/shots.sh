#!/bin/sh
# Draws every screen in light, dark and with large text, and saves the pictures.
#   ./shots.sh FOLDER [SERIAL]      with a running emulator: see emulator.sh
set -eu
cd "$(dirname "$0")"
out=${1:?where should the pictures go?}
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
adb() { "$ANDROID_HOME/platform-tools/adb" -s "$serial" "$@"; }
serial=${2:-emulator-5556}
./gradlew --console=plain -q :app:assembleDebug :app:assembleDebugAndroidTest
adb install -r -t app/build/outputs/apk/debug/app-debug.apk >/dev/null
adb install -r -t app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk >/dev/null
adb shell am instrument -w -e class bloodchat.ShotsTest dev.bloodchat.app.test/bloodchat.TestRunner | grep -E '^(OK|FAILURES)'
mkdir -p "$out"
adb pull -q /sdcard/Android/data/dev.bloodchat.app/files/shots/. "$out"
