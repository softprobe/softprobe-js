#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
platform="${1:?android or ios}"
device="${2:?simulator UDID or emulator serial}"
out="$(mktemp -d)"
trap 'rm -rf "$out"' EXIT
case "$platform" in
  android)
    sdk="${ANDROID_HOME:?set ANDROID_HOME}"
    tools="$sdk/build-tools/35.0.0"
    jar="$sdk/platforms/android-35/android.jar"
    "$tools/aapt2" link -I "$jar" --manifest AndroidManifest.xml --min-sdk-version 26 \
      --target-sdk-version 35 -o "$out/probe.apk"
    javac --release 17 -cp "$jar" -d "$out" PaymentActivity.java
    "$tools/d8" --lib "$jar" --min-api 26 --output "$out" "$out"/org/softprobe/payment/*.class
    (cd "$out" && zip -q probe.apk classes.dex)
    "$tools/zipalign" -f 4 "$out/probe.apk" "$out/aligned.apk"
    keytool -genkeypair -keystore "$out/fixture.jks" -storepass android -keypass android \
      -alias fixture -keyalg RSA -keysize 2048 -dname "CN=Payment probe" >/dev/null
    "$tools/apksigner" sign --ks "$out/fixture.jks" --ks-pass pass:android "$out/aligned.apk"
    adb -s "$device" install -r "$out/aligned.apk"
    ;;
  ios)
    app="$out/Payment.app"
    mkdir "$app"
    xcrun --sdk iphonesimulator swiftc -parse-as-library -target "$(uname -m)-apple-ios17.0-simulator" \
      -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" Payment.swift -o "$app/Payment"
    python3 - "$app/Info.plist" <<'PY'
import plistlib
import sys

with open(sys.argv[1], "wb") as output:
    plistlib.dump(dict(
        CFBundleIdentifier="org.softprobe.payment", CFBundleExecutable="Payment",
        CFBundleName="Payment", CFBundleVersion="1", CFBundleShortVersionString="1.0",
        CFBundlePackageType="APPL", MinimumOSVersion="17.0", UILaunchScreen={},
        NSAppTransportSecurity={"NSAllowsLocalNetworking": True}
    ), output)
PY
    codesign --force --sign - "$app"
    xcrun simctl install "$device" "$app"
    ;;
  *) exit 2 ;;
esac
