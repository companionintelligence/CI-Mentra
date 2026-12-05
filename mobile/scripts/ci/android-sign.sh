#!/usr/bin/env bash
# Signs release artifacts that Gradle left unsigned (-PcompanionUnsignedRelease=true).
#
#   android-sign.sh throwaway <unsigned.apk> <signed.apk>
#       Signs with a key made for this run and deleted afterwards, so the APK installs on a test
#       device. No store accepts it, and each run makes a new key, so uninstall the app before
#       installing the APK from another run. Needs BUILD_TOOLS (an Android build-tools directory).
#   android-sign.sh upload-key <unsigned.aab> <signed.aab>
#       Signs the app bundle with the Google Play upload key. Needs ANDROID_KEYSTORE_BASE64,
#       ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS and ANDROID_KEY_PASSWORD. The key material
#       leaves the environment before any other program starts, and the certificate holder's
#       names are masked.
#
# Both need RUNNER_TEMP.
set -euo pipefail

mode="${1:-}"
input="${2:-}"
output="${3:-}"
usage() {
  echo "usage: android-sign.sh throwaway|upload-key <unsigned input> <signed output>" >&2
  exit 2
}
case "$mode" in
  throwaway | upload-key) ;;
  *) usage ;;
esac
if [ ! -f "$input" ] || [ -z "$output" ]; then
  usage
fi

fail() {
  echo "::error title=Android signing::$1"
  exit 1
}

require() {
  local name
  for name in "$@"; do
    if [ -z "${!name:-}" ]; then
      fail "$name is not set"
    fi
  done
}

if [ "$mode" = upload-key ]; then
  require RUNNER_TEMP ANDROID_KEYSTORE_BASE64 ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_ALIAS ANDROID_KEY_PASSWORD
  keystore_base64="$ANDROID_KEYSTORE_BASE64"
  store_password="$ANDROID_KEYSTORE_PASSWORD"
  key_alias="$ANDROID_KEY_ALIAS"
  key_password="$ANDROID_KEY_PASSWORD"
  unset ANDROID_KEYSTORE_BASE64 ANDROID_KEYSTORE_PASSWORD ANDROID_KEY_ALIAS ANDROID_KEY_PASSWORD
else
  require RUNNER_TEMP BUILD_TOOLS
fi

umask 077
work="$(mktemp -d "$RUNNER_TEMP/android-signing.XXXXXX")"
trap 'rm -rf "$work"' EXIT
mkdir -p "$(dirname "$output")"

if [ "$mode" = throwaway ]; then
  if "$BUILD_TOOLS/apksigner" verify "$input" >/dev/null 2>&1; then
    fail "$input is already signed; build it with -PcompanionUnsignedRelease=true"
  fi
  password="$(openssl rand -hex 24)"
  SIGNING_PASSWORD="$password" keytool -genkeypair -keystore "$work/throwaway.p12" -storetype PKCS12 \
    -storepass:env SIGNING_PASSWORD -keypass:env SIGNING_PASSWORD -alias throwaway \
    -keyalg RSA -keysize 2048 -validity 30 -dname "CN=Throwaway test key"
  SIGNING_PASSWORD="$password" "$BUILD_TOOLS/apksigner" sign --ks "$work/throwaway.p12" \
    --ks-key-alias throwaway --ks-pass env:SIGNING_PASSWORD --key-pass env:SIGNING_PASSWORD \
    --v4-signing-enabled false --out "$output" "$input"
  "$BUILD_TOOLS/apksigner" verify "$output"
  "$BUILD_TOOLS/zipalign" -c -P 16 4 "$output" || fail "the signed APK lost its 16 KB alignment"
  echo "Signed $output with a throwaway key, for installing on test devices only."
  exit 0
fi

entries="$(unzip -Z1 "$input")"
if grep -qiE '^META-INF/[^/]+\.(SF|RSA|DSA|EC)$' <<<"$entries"; then
  fail "$input is already signed; build it with -PcompanionUnsignedRelease=true"
fi
printf '%s' "$keystore_base64" | base64 --decode >"$work/upload.keystore" || fail "ANDROID_KEYSTORE_BASE64 is not base64"
unset keystore_base64
details="$(STORE_PASSWORD="$store_password" keytool -J-Duser.language=en -list -v \
  -keystore "$work/upload.keystore" -storepass:env STORE_PASSWORD -alias "$key_alias" 2>&1)" ||
  fail "the upload keystore could not be read: check ANDROID_KEYSTORE_BASE64, ANDROID_KEYSTORE_PASSWORD and ANDROID_KEY_ALIAS"

mask() {
  if [ -n "$1" ]; then
    echo "::add-mask::$1"
  fi
}

trim() {
  local text="$1"
  text="${text#"${text%%[![:space:]]*}"}"
  text="${text%"${text##*[![:space:]]}"}"
  printf '%s' "$text"
}

# The certificate's owner and issuer, whole and by name, before anything can print them.
while IFS= read -r line; do
  case "$line" in
    Owner:* | Issuer:*)
      distinguished_name="$(trim "${line#*:}")"
      mask "$distinguished_name"
      while IFS= read -r part; do
        case "$part" in
          *CN=* | *O=* | *OU=* | *EMAILADDRESS=*) mask "$(trim "${part#*=}")" ;;
        esac
      done < <(tr ',' '\n' <<<"$distinguished_name")
      ;;
  esac
done <<<"$details"

if ! STORE_PASSWORD="$store_password" KEY_PASSWORD="$key_password" jarsigner -J-Duser.language=en \
  -keystore "$work/upload.keystore" -storepass:env STORE_PASSWORD -keypass:env KEY_PASSWORD \
  -signedjar "$output" "$input" "$key_alias" >"$work/jarsigner.log" 2>&1; then
  cat "$work/jarsigner.log"
  fail "jarsigner could not sign the bundle: check ANDROID_KEY_PASSWORD"
fi
jarsigner -J-Duser.language=en -verify "$output" >"$work/verify.log" 2>&1 || true
if ! grep -q '^jar verified' "$work/verify.log"; then
  cat "$work/verify.log"
  fail "the signed bundle does not verify"
fi

signer="$(keytool -J-Duser.language=en -printcert -jarfile "$output")"
expected="$(awk '$1 == "SHA256:" { print $2; exit }' <<<"$details")"
actual="$(awk '$1 == "SHA256:" { print $2; exit }' <<<"$signer")"
if [ -z "$actual" ] || [ "$actual" != "$expected" ]; then
  fail "the signed bundle does not carry the upload key's certificate"
fi
echo "Signed $output with the upload key (certificate SHA-256 $actual)."
