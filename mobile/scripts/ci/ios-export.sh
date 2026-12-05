#!/usr/bin/env bash
# Signs an unsigned device archive for the App Store.
#
#   ios-export.sh export   writes the signed IPA and SHA256SUMS to $EXPORT_DIR
#   ios-export.sh upload   signs the same archive again and uploads it to App Store Connect
#
# Environment: ARCHIVE_PATH, BUNDLE_ID, RUNNER_TEMP, APPLE_TEAM_ID, IOS_DIST_CERT_P12_BASE64,
# IOS_DIST_CERT_PASSWORD, IOS_PROVISIONING_PROFILE_BASE64; EXPORT_DIR for export; and
# APPSTORE_KEY_ID, APPSTORE_ISSUER_ID, APPSTORE_PRIVATE_KEY (the text of the .p8 key) for upload.
#
# The key material leaves the environment before any other program starts. The keychain, the
# installed profile and the key files are removed on exit. The names of the signing identity, the
# certificate holder and the provisioning profile are masked before anything else can print them.
set -euo pipefail

mode="${1:-}"
case "$mode" in
  export | upload) ;;
  *)
    echo "usage: ios-export.sh export|upload" >&2
    exit 2
    ;;
esac

fail() {
  echo "::error title=iOS signing::$1"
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

require ARCHIVE_PATH BUNDLE_ID RUNNER_TEMP APPLE_TEAM_ID \
  IOS_DIST_CERT_P12_BASE64 IOS_DIST_CERT_PASSWORD IOS_PROVISIONING_PROFILE_BASE64
if [ "$mode" = export ]; then
  require EXPORT_DIR
else
  require APPSTORE_KEY_ID APPSTORE_ISSUER_ID APPSTORE_PRIVATE_KEY
fi

certificate_base64="$IOS_DIST_CERT_P12_BASE64"
certificate_password="$IOS_DIST_CERT_PASSWORD"
profile_base64="$IOS_PROVISIONING_PROFILE_BASE64"
private_key="${APPSTORE_PRIVATE_KEY:-}"
unset IOS_DIST_CERT_P12_BASE64 IOS_DIST_CERT_PASSWORD IOS_PROVISIONING_PROFILE_BASE64 APPSTORE_PRIVATE_KEY

team_pattern='^[A-Z0-9]{10}$'
[[ $APPLE_TEAM_ID =~ $team_pattern ]] || fail "APPLE_TEAM_ID must be the 10 character team id"
if [ "$mode" = upload ]; then
  key_id_pattern='^[A-Z0-9]+$'
  [[ $APPSTORE_KEY_ID =~ $key_id_pattern ]] || fail "APPSTORE_KEY_ID must be the key id of the App Store Connect API key"
fi
[ -d "$ARCHIVE_PATH" ] || fail "there is no archive at $ARCHIVE_PATH"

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

mask "$APPLE_TEAM_ID"

umask 077
work="$(mktemp -d "$RUNNER_TEMP/ios-signing.XXXXXX")"
keychain="$work/signing.keychain-db"
installed_profiles=()
original_keychains=()
keychain_listed=false

cleanup() {
  local status=$?
  set +e
  if [ "$keychain_listed" = true ]; then
    security list-keychains -d user -s ${original_keychains[@]+"${original_keychains[@]}"}
  fi
  if [ -e "$keychain" ]; then
    security delete-keychain "$keychain"
  fi
  local profile
  for profile in ${installed_profiles[@]+"${installed_profiles[@]}"}; do
    rm -f "$profile"
  done
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

# A keychain of our own for the distribution certificate.
keychain_password="$(openssl rand -hex 24)"
printf '%s' "$certificate_base64" | base64 --decode >"$work/certificate.p12" || fail "IOS_DIST_CERT_P12_BASE64 is not base64"
security create-keychain -p "$keychain_password" "$keychain"
security set-keychain-settings -lut 3600 "$keychain"
security unlock-keychain -p "$keychain_password" "$keychain"
security import "$work/certificate.p12" -k "$keychain" -f pkcs12 -P "$certificate_password" \
  -T /usr/bin/codesign -T /usr/bin/security >/dev/null ||
  fail "the distribution certificate could not be imported: check IOS_DIST_CERT_PASSWORD"
rm -f "$work/certificate.p12"
unset certificate_base64 certificate_password
security set-key-partition-list -S apple-tool:,apple: -s -k "$keychain_password" "$keychain" >/dev/null

while IFS= read -r line; do
  line="$(trim "$line")"
  line="${line#\"}"
  line="${line%\"}"
  if [ -n "$line" ]; then
    original_keychains+=("$line")
  fi
done < <(security list-keychains -d user)
keychain_listed=true
security list-keychains -d user -s "$keychain" ${original_keychains[@]+"${original_keychains[@]}"}

# The one Apple distribution identity of this team in the certificate.
identities="$(security find-identity -v -p codesigning "$keychain")"
identity_pattern='^[[:space:]]*[0-9]+\)[[:space:]]+([0-9A-Fa-f]{40})[[:space:]]+"(.*)"'
identity=''
identity_name=''
found=0
while IFS= read -r line; do
  if [[ $line =~ $identity_pattern ]]; then
    hash="${BASH_REMATCH[1]}"
    name="${BASH_REMATCH[2]}"
    holder="${name#*: }"
    holder="${holder% (*}"
    mask "$hash"
    mask "$name"
    mask "$holder"
    case "$name" in
      "Apple Distribution: "*"($APPLE_TEAM_ID)" | "iPhone Distribution: "*"($APPLE_TEAM_ID)")
        identity="$hash"
        identity_name="$name"
        found=$((found + 1))
        ;;
    esac
  fi
done <<<"$identities"
[ "$found" -eq 1 ] || fail "IOS_DIST_CERT_P12_BASE64 must hold one valid Apple distribution identity of APPLE_TEAM_ID; found $found"

subject="$(security find-certificate -c "$identity_name" -p "$keychain" 2>/dev/null |
  openssl x509 -noout -subject -nameopt multiline,utf8 2>/dev/null || true)"
while IFS= read -r line; do
  case "$line" in
    *commonName*=* | *organizationName*=* | *organizationalUnitName*=* | *userId*=*)
      mask "$(trim "${line#*=}")"
      ;;
  esac
done <<<"$subject"

# The App Store provisioning profile.
printf '%s' "$profile_base64" | base64 --decode >"$work/profile.mobileprovision" || fail "IOS_PROVISIONING_PROFILE_BASE64 is not base64"
unset profile_base64
security cms -D -i "$work/profile.mobileprovision" >"$work/profile.plist" 2>/dev/null ||
  fail "IOS_PROVISIONING_PROFILE_BASE64 is not a provisioning profile"

profile_value() {
  plutil -extract "$1" raw -o - "$work/profile.plist" 2>/dev/null || true
}

for key in Name TeamName AppIDName UUID; do
  mask "$(profile_value "$key")"
done
uuid="$(profile_value UUID)"
uuid_pattern='^[0-9A-Fa-f-]{36}$'
[[ $uuid =~ $uuid_pattern ]] || fail "the provisioning profile has no UUID"
[ "$(profile_value TeamIdentifier.0)" = "$APPLE_TEAM_ID" ] || fail "the provisioning profile belongs to another team"
[ "$(profile_value Entitlements.application-identifier)" = "$APPLE_TEAM_ID.$BUNDLE_ID" ] ||
  fail "the provisioning profile is not for $BUNDLE_ID"
if [ -n "$(profile_value ProvisionedDevices)" ] || [ -n "$(profile_value ProvisionsAllDevices)" ] ||
  [ "$(profile_value Entitlements.get-task-allow)" = true ]; then
  fail "the provisioning profile is not an App Store distribution profile"
fi
expires="$(profile_value ExpirationDate)"
now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
[[ -n $expires && $expires > $now ]] || fail "the provisioning profile has expired"

for directory in "$HOME/Library/MobileDevice/Provisioning Profiles" \
  "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"; do
  mkdir -p "$directory"
  target="$directory/$uuid.mobileprovision"
  if [ ! -e "$target" ]; then
    installed_profiles+=("$target")
    cp "$work/profile.mobileprovision" "$target"
  fi
done

destination='export'
if [ "$mode" = upload ]; then
  destination='upload'
fi
options="$work/ExportOptions.plist"
cat >"$options" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>$destination</string>
  <key>teamID</key><string>$APPLE_TEAM_ID</string>
  <key>signingStyle</key><string>manual</string>
  <key>signingCertificate</key><string>$identity</string>
  <key>provisioningProfiles</key>
  <dict>
    <key>$BUNDLE_ID</key><string>$uuid</string>
  </dict>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>stripSwiftSymbols</key><true/>
  <key>uploadSymbols</key><true/>
</dict>
</plist>
EOF
plutil -lint "$options" >/dev/null

arguments=(-exportArchive -archivePath "$ARCHIVE_PATH" -exportOptionsPlist "$options" -exportPath "$work/export")
if [ "$mode" = upload ]; then
  key_file="$work/AuthKey_$APPSTORE_KEY_ID.p8"
  printf '%s\n' "$private_key" >"$key_file"
  arguments+=(-authenticationKeyPath "$key_file" -authenticationKeyID "$APPSTORE_KEY_ID"
    -authenticationKeyIssuerID "$APPSTORE_ISSUER_ID")
fi
unset private_key

xcodebuild "${arguments[@]}"

if [ "$mode" = upload ]; then
  echo "Uploaded to App Store Connect. The build appears in TestFlight after Apple processes it."
  exit 0
fi

shopt -s nullglob
ipas=("$work"/export/*.ipa)
shopt -u nullglob
[ "${#ipas[@]}" -eq 1 ] || fail "expected one .ipa from the export, found ${#ipas[@]}"
unzip -q "${ipas[0]}" -d "$work/unpacked"
for signed_app in "$work"/unpacked/Payload/*.app; do
  codesign --verify --deep --strict "$signed_app" || fail "the app in the IPA does not verify"
done
mkdir -p "$EXPORT_DIR"
cp "${ipas[0]}" "$EXPORT_DIR/"
ipa_name="$(basename "${ipas[0]}")"
(cd "$EXPORT_DIR" && shasum -a 256 "$ipa_name" >SHA256SUMS)
echo "Signed $ipa_name for the App Store."
