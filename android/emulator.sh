#!/bin/sh
# Starts an emulator without a window, and answers its serial number once it has booted.
#   ./emulator.sh 37      Android 17, the newest, on port 5556
#   ./emulator.sh 31      Android 12, the oldest we support, with little memory, on port 5558
# Stop it with: adb -s SERIAL emu kill
set -eu
api=${1:?which Android? 37 or 31}
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
case "$api" in
  37) port=5556 image=37.2 memory=2048 device=pixel_8 ;;
  31) port=5558 image=31 memory=1536 device=pixel ;;
  *) echo "Only 37 and 31 are set up." >&2; exit 2 ;;
esac
serial=emulator-$port
name=bloodchat-$api
adb="$ANDROID_HOME/platform-tools/adb"

if [ "$("$adb" -s "$serial" get-state 2>/dev/null || :)" != device ]; then
  if ! "$ANDROID_HOME/emulator/emulator" -list-avds | grep -qx "$name"; then
    echo no | "$ANDROID_HOME/cmdline-tools/latest/bin/avdmanager" --silent create avd --name "$name" \
      --package "system-images;android-$image;google_apis;x86_64" --device "$device" >&2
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
is=$("$adb" -s "$serial" shell getprop ro.build.version.sdk | tr -d '\r')
[ "$is" = "$api" ] || { echo "$serial is running API $is, not $api. Stop it first: adb -s $serial emu kill" >&2; exit 1; }
# Animations only make tests slow and unsteady.
for scale in window_animation_scale transition_animation_scale animator_duration_scale; do
  "$adb" -s "$serial" shell settings put global "$scale" 0
done
echo "$serial"
