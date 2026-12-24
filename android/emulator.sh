#!/bin/sh
# Starts an emulator without a window, and answers its serial number once it has booted.
#   ./emulator.sh 36      a current phone, on port 5556
#   ./emulator.sh 26      the oldest Android we support, with little memory, on port 5558
# Stop it with: adb -s SERIAL emu kill
set -eu
api=${1:?which Android? 36 or 26}
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
case "$api" in
  36) port=5556 memory=2048 device=pixel_8 ;;
  26) port=5558 memory=1536 device=pixel ;;
  *) echo "Only 36 and 26 are set up." >&2; exit 2 ;;
esac
serial=emulator-$port
name=bloodchat-$api
adb="$ANDROID_HOME/platform-tools/adb"

if [ "$("$adb" -s "$serial" get-state 2>/dev/null || :)" != device ]; then
  if ! "$ANDROID_HOME/emulator/emulator" -list-avds | grep -qx "$name"; then
    echo no | "$ANDROID_HOME/cmdline-tools/latest/bin/avdmanager" --silent create avd --name "$name" \
      --package "system-images;android-$api;google_apis;x86_64" --device "$device" >&2
  fi
  log="${TMPDIR:-/tmp}/$name.log"
  setsid "$ANDROID_HOME/emulator/emulator" -avd "$name" -port "$port" -memory "$memory" -cores 4 \
    -no-window -no-audio -no-boot-anim -no-snapshot -no-metrics -gpu swiftshader_indirect >"$log" 2>&1 </dev/null &
fi
tries=0
until [ "$("$adb" -s "$serial" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 240 ] || { echo "The emulator didn't start. See ${log:-its window}." >&2; exit 1; }
  sleep 1
done
# Animations only make tests slow and unsteady.
for scale in window_animation_scale transition_animation_scale animator_duration_scale; do
  "$adb" -s "$serial" shell settings put global "$scale" 0
done
echo "$serial"
