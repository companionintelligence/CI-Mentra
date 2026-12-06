#!/usr/bin/env bash
# Checks a built iOS app against what the App Store asks of it. Runs on macOS (plutil).
# Usage: ios-check.sh <App.app> simulator|device
# Environment: EXPECTED_BUNDLE_ID, EXPECTED_VERSION, EXPECTED_BUILD.
set -euo pipefail

app="${1:-}"
kind="${2:-}"
case "$kind" in
  simulator) sdk=iphonesimulator ;;
  device) sdk=iphoneos ;;
  *)
    echo "usage: ios-check.sh <App.app> simulator|device" >&2
    exit 2
    ;;
esac
plist="$app/Info.plist"

problems=0
problem() {
  echo "::error title=iOS $kind build::$1"
  problems=$((problems + 1))
}

if [ ! -f "$plist" ]; then
  problem "there is no Info.plist in $app"
  exit 1
fi

# value <key path> [property list]: the raw value, or nothing when the key is absent.
value() {
  plutil -extract "$1" raw -o - "${2:-$plist}" 2>/dev/null || true
}

has() {
  plutil -extract "$1" xml1 -o - "$plist" >/dev/null 2>&1
}

expect() {
  local found
  found="$(value "$1")"
  if [ "$found" != "$2" ]; then
    problem "$1 is '${found:-missing}', expected '$2'"
  fi
}

expect CFBundleIdentifier "${EXPECTED_BUNDLE_ID:?}"
expect CFBundleShortVersionString "${EXPECTED_VERSION:?}"
expect CFBundleVersion "${EXPECTED_BUILD:?}"
# The app uses only exempt encryption, and the Bluetooth SDK's analytics stay off.
expect ITSAppUsesNonExemptEncryption false
expect MentraBluetoothSdkAnalyticsDisabled true

minimum="$(value MinimumOSVersion)"
major="${minimum%%.*}"
number='^[0-9]+$'
if ! [[ $major =~ $number ]] || [ "$major" -lt 15 ]; then
  problem "the deployment target is '${minimum:-missing}'; it must be iOS 15 or newer"
fi

sdk_name="$(value DTSDKName)"
sdk_version="${sdk_name#"$sdk"}"
sdk_major="${sdk_version%%.*}"
if [ "$sdk_version" = "$sdk_name" ] || ! [[ $sdk_major =~ $number ]]; then
  problem "built with the SDK '${sdk_name:-unknown}', expected $sdk"
elif [ "$sdk_major" -lt 26 ]; then
  problem "built with $sdk_name; App Store uploads need the iOS 26 SDK or newer"
elif [ "$sdk_major" -lt 27 ]; then
  echo "::warning title=iOS SDK::Built with $sdk_name. From April 2027 App Store uploads need the iOS 27 SDK: run this workflow with Xcode 27."
fi

if [ -z "$(value UILaunchStoryboardName)" ] && ! has UILaunchScreen; then
  problem "there is no launch screen key (UILaunchStoryboardName or UILaunchScreen)"
fi
if ! has UIApplicationSceneManifest; then
  problem "there is no UIApplicationSceneManifest; apps built with the iOS 27 SDK need the UIScene life cycle"
fi
if [ ! -s "$app/main.jsbundle" ]; then
  problem "the JavaScript bundle (main.jsbundle) is missing"
fi

# The required-reason API categories a privacy manifest lists.
categories() {
  plutil -convert xml1 -o - "$1" 2>/dev/null | grep -o 'NSPrivacyAccessedAPICategory[A-Za-z]*' | sort -u || true
}

manifest="$app/PrivacyInfo.xcprivacy"
declared=''
if [ ! -f "$manifest" ]; then
  problem "the app has no PrivacyInfo.xcprivacy"
elif ! plutil -lint "$manifest" >/dev/null; then
  problem "PrivacyInfo.xcprivacy is not a valid property list"
else
  declared="$(categories "$manifest")"
  if [ "$(value NSPrivacyTracking "$manifest")" = true ]; then
    echo "::warning title=Privacy manifest::The app's privacy manifest declares tracking."
  fi
  # Manifests inside bundled libraries describe their own code; a category missing from the
  # app's manifest is worth a look.
  while IFS= read -r nested; do
    for category in $(categories "$nested"); do
      if ! grep -qxF "$category" <<<"$declared"; then
        echo "::warning title=Privacy manifest::$category is listed by ${nested#"$app"/} and not by the app's manifest."
      fi
    done
  done < <(find "$app" -mindepth 2 -name PrivacyInfo.xcprivacy)
fi

{
  echo "#### iOS $kind build"
  echo
  echo "- $(value CFBundleIdentifier) $(value CFBundleShortVersionString) ($(value CFBundleVersion)), minimum iOS ${minimum:-unknown}, SDK ${sdk_name:-unknown}"
  echo "- Required-reason API categories in the privacy manifest: $(echo "${declared:-none}" | tr '\n' ' ')"
} >>"${GITHUB_STEP_SUMMARY:-/dev/null}"

if [ "$problems" -gt 0 ]; then
  exit 1
fi
echo "iOS $kind build checks passed."
