#!/usr/bin/env bash
# The server image, kept as an OCI archive between the build and publish jobs of
# .github/workflows/publish-image.yml.
#
#   image-archive.sh check <archive>
#       The archive holds one image index with the digest the build reported, and that index has
#       every platform in PLATFORMS (space separated).
#   image-archive.sh publish <archive>
#       Pushes that index unchanged to each tag in TAGS (one image reference per line) and checks
#       that the registry serves DIGEST for each. Needs GHCR_USER, GHCR_TOKEN and RUNNER_TEMP.
#       Each tag is added to the job summary (GITHUB_STEP_SUMMARY) as soon as it is pushed, so a
#       later failure cannot hide a tag that is already on the registry.
#
# Both need DIGEST (sha256:...). Uses tar, jq, shasum and, to publish, skopeo.
set -euo pipefail

# The registry token is read once and taken out of the environment before any other tool starts, so
# tar, jq and shasum never see it. Only `skopeo login` is given it, on standard input.
token="${GHCR_TOKEN:-}"
unset GHCR_TOKEN

mode="${1:-}"
archive="${2:-}"
case "$mode" in
  check | publish) ;;
  *)
    echo "usage: image-archive.sh check|publish <archive>" >&2
    exit 2
    ;;
esac

fail() {
  echo "::error title=Server image::$1"
  exit 1
}

digest_pattern='^sha256:[0-9a-f]{64}$'
[[ ${DIGEST:-} =~ $digest_pattern ]] || fail "DIGEST must be the sha256 digest of the built image"
[ -f "$archive" ] || fail "there is no image archive at $archive"

blob="blobs/sha256/${DIGEST#sha256:}"

# The archive must hold exactly the image that was built.
index="$(tar -xOf "$archive" index.json)" || fail "the archive has no index.json"
count="$(jq -r '.manifests | length' <<<"$index")"
[ "$count" = 1 ] || fail "expected one image in the archive, found $count"
held="$(jq -r '.manifests[0].digest' <<<"$index")"
[ "$held" = "$DIGEST" ] || fail "the archive holds $held, not the built $DIGEST"
actual="sha256:$(tar -xOf "$archive" "$blob" | shasum -a 256 | cut -d' ' -f1)"
[ "$actual" = "$DIGEST" ] || fail "the image index in the archive does not match its digest"

if [ "$mode" = check ]; then
  platforms="$(tar -xOf "$archive" "$blob" | jq -r '.manifests[]? | "\(.platform.os)/\(.platform.architecture)"')"
  read -r -a wanted <<<"${PLATFORMS:?}"
  for platform in "${wanted[@]}"; do
    grep -qxF -- "$platform" <<<"$platforms" || fail "the image has no $platform build"
  done
  echo "The archive holds $DIGEST for $PLATFORMS."
  exit 0
fi

for name in TAGS GHCR_USER RUNNER_TEMP; do
  [ -n "${!name:-}" ] || fail "$name is not set"
done
[ -n "$token" ] || fail "GHCR_TOKEN is not set"

work="$(mktemp -d "$RUNNER_TEMP/ghcr.XXXXXX")"
trap 'rm -rf "$work"' EXIT
auth="$work/auth.json"
printf '%s' "$token" | skopeo login --authfile "$auth" --username "$GHCR_USER" --password-stdin ghcr.io
unset token

summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
published=0
while IFS= read -r reference; do
  [ -n "$reference" ] || continue
  case "$reference" in
    ghcr.io/*) ;;
    *) fail "$reference is not on ghcr.io" ;;
  esac
  skopeo copy --all --preserve-digests --authfile "$auth" "oci-archive:$archive" "docker://$reference"
  # From here on the tag is on the registry, whatever fails next, so the summary says so now.
  [ "$published" -gt 0 ] || printf '### Tags pushed to GHCR\n\n' >>"$summary"
  echo "- \`$reference\`" >>"$summary"
  published=$((published + 1))
  served="sha256:$(skopeo inspect --raw --authfile "$auth" "docker://$reference" | shasum -a 256 | cut -d' ' -f1)"
  [ "$served" = "$DIGEST" ] || fail "$reference serves $served instead of $DIGEST"
  echo "Pushed $reference ($DIGEST)."
done <<<"$TAGS"
[ "$published" -gt 0 ] || fail "there are no tags to push"
