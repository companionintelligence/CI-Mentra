#!/usr/bin/env bash
# Checks the unsigned release APK and app bundle of the Android app against Google Play's rules.
# Usage: android-check.sh <app.apk> <app.aab>
# Environment: BUILD_TOOLS (an Android build-tools directory, 35 or newer), BUNDLETOOL_JAR,
# RUNNER_TEMP, EXPECTED_ID, EXPECTED_VERSION, EXPECTED_VERSION_CODE, BLOCKED_PERMISSIONS (the
# permissions app.config.ts removes, space separated).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
apk="${1:-}"
aab="${2:-}"
if [ ! -f "$apk" ] || [ ! -f "$aab" ]; then
  echo "usage: android-check.sh <app.apk> <app.aab>" >&2
  exit 2
fi
: "${BUILD_TOOLS:?}" "${BUNDLETOOL_JAR:?}" "${RUNNER_TEMP:?}" "${EXPECTED_ID:?}" "${EXPECTED_VERSION:?}" \
  "${EXPECTED_VERSION_CODE:?}" "${BLOCKED_PERMISSIONS:?}"
minimum_target=36

problems=0
problem() {
  echo "::error title=Android build::$1"
  problems=$((problems + 1))
}

work="$(mktemp -d "$RUNNER_TEMP/android-check.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# Gradle leaves both unsigned (-PcompanionUnsignedRelease=true), for signing in a later step.
if "$BUILD_TOOLS/apksigner" verify "$apk" >/dev/null 2>&1; then
  problem "the APK came out of the build already signed"
fi
entries="$(unzip -Z1 "$aab")"
if grep -qiE '^META-INF/[^/]+\.(SF|RSA|DSA|EC)$' <<<"$entries"; then
  problem "the app bundle came out of the build already signed"
fi

# 16 KB memory pages: uncompressed libraries on 16 KB boundaries in the APK, loadable segments
# aligned to 16 KB in every 64-bit library, and the bundle asking Play to keep that alignment.
if "$BUILD_TOOLS/zipalign" -c -P 16 -v 4 "$apk" >"$work/zipalign.log" 2>&1; then
  echo "zipalign: $apk is aligned for 16 KB pages"
else
  grep -v '(OK' "$work/zipalign.log" | tail -n 40 || true
  problem "the APK is not aligned for 16 KB pages (zipalign -c -P 16 -v 4)"
fi
if ! node "$here/elf-alignment.mjs" "$apk" "$aab"; then
  problem "a native library is not built for 16 KB pages"
fi
if bundle_config="$(java -jar "$BUNDLETOOL_JAR" dump config --bundle="$aab")"; then
  case "$bundle_config" in
    *PAGE_ALIGNMENT_16K*) echo "bundletool: the bundle asks Play for 16 KB aligned libraries" ;;
    *) problem "the app bundle's configuration does not set PAGE_ALIGNMENT_16K" ;;
  esac
else
  problem "bundletool could not read the app bundle"
fi

# Identity, version, target API and permissions, as Google Play will read them.
badging="$("$BUILD_TOOLS/aapt2" dump badging "$apk")"
package_line="$(grep -m1 '^package: ' <<<"$badging" || true)"

attribute() {
  sed -n "s/.* $1='\([^']*\)'.*/\1/p" <<<"$package_line"
}

manifest() {
  java -jar "$BUNDLETOOL_JAR" dump manifest --bundle="$aab" --xpath="$1" 2>/dev/null || true
}

expect() {
  if [ "$2" != "$3" ]; then
    problem "$1 is '${2:-missing}', expected '$3'"
  fi
}

apk_target="$(sed -n "s/^targetSdkVersion:'\([0-9]*\)'.*/\1/p" <<<"$badging")"
aab_target="$(manifest /manifest/uses-sdk/@android:targetSdkVersion)"
expect "the APK's applicationId" "$(attribute name)" "$EXPECTED_ID"
expect "the APK's versionName" "$(attribute versionName)" "$EXPECTED_VERSION"
expect "the APK's versionCode" "$(attribute versionCode)" "$EXPECTED_VERSION_CODE"
expect "the bundle's applicationId" "$(manifest /manifest/@package)" "$EXPECTED_ID"
expect "the bundle's versionName" "$(manifest /manifest/@android:versionName)" "$EXPECTED_VERSION"
expect "the bundle's versionCode" "$(manifest /manifest/@android:versionCode)" "$EXPECTED_VERSION_CODE"
for target in "APK:$apk_target" "bundle:$aab_target"; do
  level="${target#*:}"
  number='^[0-9]+$'
  if ! [[ $level =~ $number ]] || [ "$level" -lt "$minimum_target" ]; then
    problem "the ${target%%:*} targets API '${level:-unknown}'; Google Play needs $minimum_target or newer"
  fi
done

permissions="$(sed -n "s/^uses-permission[^:]*: name='\([^']*\)'.*/\1/p" <<<"$badging" | sort -u)"
read -r -a blocked <<<"$BLOCKED_PERMISSIONS"
for permission in ${blocked[@]+"${blocked[@]}"}; do
  if grep -qxF -- "$permission" <<<"$permissions"; then
    problem "the APK asks for $permission, which app.config.ts removes"
  fi
done

{
  echo "#### Android release build"
  echo
  echo "- $(attribute name) $(attribute versionName) (versionCode $(attribute versionCode)), target API ${apk_target:-unknown}"
  echo "- Permissions in the APK:"
  awk 'NF { print "  - " $0 }' <<<"$permissions"
} >>"${GITHUB_STEP_SUMMARY:-/dev/null}"

if [ "$problems" -gt 0 ]; then
  exit 1
fi
echo "Android release checks passed."
