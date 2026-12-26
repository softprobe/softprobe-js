#!/usr/bin/env bash
set -euo pipefail
export PATH="$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
export ANDROID_USER_HOME="$RUNNER_TEMP/android-user"
export ANDROID_AVD_HOME="$ANDROID_USER_HOME/avd"
mkdir -p "$ANDROID_AVD_HOME"
serial=emulator-5554
image="system-images;android-35;google_apis;x86_64"
sudo chown "$USER" /dev/kvm
sdkmanager --install "platforms;android-35" "build-tools;35.0.0" "emulator" "$image" </dev/null
echo no | avdmanager create avd -n payment -k "$image" -d pixel_6
test -f "$ANDROID_AVD_HOME/payment.ini"
"$ANDROID_HOME/emulator/emulator" -list-avds | grep -Fx payment
adb start-server
"$ANDROID_HOME/emulator/emulator" -avd payment -no-window -no-audio -no-boot-anim \
  -gpu swiftshader -no-snapshot -port 5554 </dev/null >"$RUNNER_TEMP/emulator.log" 2>&1 &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT

until [[ "$(adb -s "$serial" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]]; do
  if ! kill -0 "$pid" || (( SECONDS > 420 )); then
    tail -60 "$RUNNER_TEMP/emulator.log"
    exit 1
  fi
  sleep 2
done
adb -s "$serial" shell input keyevent 82
bash test/mobile/install.sh android "$serial"
npm run mobile -- android "$serial"
npm run maestro -- android "$serial"
