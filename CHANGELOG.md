# Release notes

## Unreleased

- Portal tokens and the browser sign-in must be signed ML-DSA-65 (post-quantum). Ed25519 tokens are
  refused. `PORTAL_ML_DSA_REQUIRED=off` takes them again, for a Portal with no ML-DSA-65 key.
- The phone app no longer falls back to Ed25519 for a day when an appliance that takes only ML-DSA-65
  refuses a token for another reason, and gets the right token when an Ed25519 one is refused.

## 1.1.0 — Bluetooth phone companion and appliance API

The native iOS and Android companion uses the Mentra Bluetooth SDK to connect
the phone to glasses. The former MentraOS Cloud SDK bridge, voice loop, and
cloud manifest have been removed from the server. The server continues to
provide the Companion API, browser UI, Portal sign-in, inference, and optional
Companion Memory integration.

- Require an explicit `MENTRA_ALLOWED_USERS` owner for Portal access. An empty
  allowlist denies Portal identities. Unconfigured facade credentials deny
  arbitrary bearer tokens outside explicit local development mode.
- Bind queued phone captures to the verified Portal account and appliance
  origin. Sign-out saves pending records and deactivates the queue; sign-in
  with the same account and appliance resumes it. Unlabelled legacy records
  stay on the phone without automatic replay.
- Accept a configurable Portal origin in the phone app. Fresh installations
  default to `https://hub.ci.computer`; existing saved settings are preserved.
  The appliance derives its browser OIDC issuer and JWKS endpoint from the
  paired bare `PORTAL_OIDC_ISSUER` when explicit values are unset.
- Report server version `1.1.0` from `/health`.
- If ONNX Runtime's CocoaPods download host has a certificate mismatch,
  the iOS build uses the same version of Microsoft's NuGet package with a
  pinned SHA-512 and its Objective-C source at a pinned commit to construct
  local pods.

The native phone app is distributed and versioned separately. This release
does not include a signed phone app or verification on physical glasses.
Deployments require Portal JWT access for client `ci-mentra`, an owner
allowlist, and a separately installed phone app. Public Marketplace
availability remains gated on device testing.
