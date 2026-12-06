#!/usr/bin/env bash
# Decides what a "Mobile app" run builds, signs and uploads, from the dispatch inputs and from
# which secrets are set. It only learns whether each secret is set, never a value.
#
# Environment: PLATFORM (both, ios or android), SIGN and TESTFLIGHT (true or false), VERSION and
# BUILD_NUMBER (may be empty), HAS_<SECRET NAME> (true or false) for each signing secret.
# Writes the plan to $GITHUB_OUTPUT and $GITHUB_STEP_SUMMARY.
set -euo pipefail

fail() {
  echo "::error title=Mobile app::$1"
  exit 1
}

platform="${PLATFORM:-both}"
sign="${SIGN:-false}"
testflight="${TESTFLIGHT:-false}"
version="${VERSION:-}"
build_number="${BUILD_NUMBER:-}"

case "$platform" in
  both | ios | android) ;;
  *) fail "platform must be both, ios or android" ;;
esac
for flag in "$sign" "$testflight"; do
  case "$flag" in
    true | false) ;;
    *) fail "sign and testflight must be true or false" ;;
  esac
done

# The same limits as mobile/app.config.ts.
version_pattern='^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$'
if [ -n "$version" ] && ! [[ $version =~ $version_pattern ]]; then
  fail "version must be three numbers up to 9999 with no leading zeros, like 1.2.3"
fi
number_pattern='^[1-9][0-9]{0,9}$'
if [ -n "$build_number" ]; then
  if ! [[ $build_number =~ $number_pattern ]] || [ "$build_number" -gt 2100000000 ]; then
    fail "build_number must be a whole number from 1 to 2100000000"
  fi
fi

ios=false
android=false
if [ "$platform" != android ]; then ios=true; fi
if [ "$platform" != ios ]; then android=true; fi

if [ "$testflight" = true ]; then
  if [ "$ios" != true ]; then fail "testflight needs the iOS build: choose platform ios or both"; fi
  if [ "$sign" != true ]; then fail "testflight needs sign: only a signed build can be uploaded"; fi
  if [ -z "$build_number" ]; then
    fail "testflight needs build_number: App Store Connect refuses a build number it already has"
  fi
fi

# Prints the names of the secrets that are not set, comma separated.
missing() {
  local name flag list=''
  for name in "$@"; do
    flag="HAS_$name"
    if [ "${!flag:-false}" != true ]; then
      list="${list:+$list, }$name"
    fi
  done
  printf '%s' "$list"
}

ios_sign=false
ios_sign_note=''
if [ "$ios" != true ]; then
  ios_sign_note="iOS was not selected"
elif [ "$sign" != true ]; then
  ios_sign_note="sign is off"
else
  absent="$(missing IOS_DIST_CERT_P12_BASE64 IOS_DIST_CERT_PASSWORD IOS_PROVISIONING_PROFILE_BASE64 APPLE_TEAM_ID)"
  if [ -n "$absent" ]; then
    ios_sign_note="missing secrets: $absent"
    echo "::warning title=The iOS build stays unsigned::$ios_sign_note"
  else
    ios_sign=true
  fi
fi

upload=false
testflight_note=''
if [ "$testflight" != true ]; then
  testflight_note="testflight is off"
elif [ "$ios_sign" != true ]; then
  testflight_note="there is no signed build ($ios_sign_note)"
else
  absent="$(missing APPSTORE_KEY_ID APPSTORE_ISSUER_ID APPSTORE_PRIVATE_KEY)"
  if [ -n "$absent" ]; then
    testflight_note="missing secrets: $absent"
    echo "::warning title=No TestFlight upload::$testflight_note"
  else
    upload=true
  fi
fi

android_sign=false
android_sign_note=''
if [ "$android" != true ]; then
  android_sign_note="Android was not selected"
elif [ "$sign" != true ]; then
  android_sign_note="sign is off"
else
  absent="$(missing ANDROID_KEYSTORE_BASE64 ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_ALIAS ANDROID_KEY_PASSWORD)"
  if [ -n "$absent" ]; then
    android_sign_note="missing secrets: $absent"
    echo "::warning title=The Android app bundle stays unsigned::$android_sign_note"
  else
    android_sign=true
  fi
fi

{
  echo "ios=$ios"
  echo "android=$android"
  echo "ios_sign=$ios_sign"
  echo "testflight=$upload"
  echo "android_sign=$android_sign"
  echo "version=$version"
  echo "build_number=$build_number"
  echo "ios_sign_note=$ios_sign_note"
  echo "testflight_note=$testflight_note"
  echo "android_sign_note=$android_sign_note"
} >>"$GITHUB_OUTPUT"

answer() {
  if [ "$1" = true ]; then
    printf 'yes'
  else
    printf 'no (%s)' "$2"
  fi
}

{
  echo "### Mobile app plan"
  echo
  echo "- Version: ${version:-as in app.config.ts}; build number: ${build_number:-as in app.config.ts}"
  if [ "$ios" = true ]; then
    echo "- iOS: build; signed App Store IPA: $(answer "$ios_sign" "$ios_sign_note"); TestFlight upload: $(answer "$upload" "$testflight_note")"
  fi
  if [ "$android" = true ]; then
    echo "- Android: build; app bundle signed with the upload key: $(answer "$android_sign" "$android_sign_note")"
  fi
} >>"$GITHUB_STEP_SUMMARY"
