import dotenv from 'dotenv';
import { DEFAULT_HUB_APP_SLUG, resolveHubUrl } from './hub/inference-bootstrap.ts';
dotenv.config();

function normalizeBaseUrl(rawValue: string | undefined, fallback: string, defaultProtocol: 'http' | 'https' = 'https'): string {
  const value = rawValue?.trim();
  if (!value) return fallback;

  const withProtocol = /^https?:\/\//i.test(value) ? value : `${defaultProtocol}://${value}`;
  return withProtocol.replace(/\/+$/, '');
}

/**
 * Strip a trailing OpenAI-style `/v1` segment from a base URL.
 * The Hub inference bootstrap and CI-Server summary service hand out
 * OpenAI-compatible endpoints that already end in `/v1` (e.g.
 * `http://host.docker.internal:11434/v1`), but the providers in this repo
 * append `/v1` themselves. Normalizing here keeps a single `/v1`.
 */
function stripOpenAiSuffix(baseUrl: string): string {
  return baseUrl.replace(/\/v1$/i, '');
}

function isTruthy(rawValue: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((rawValue ?? '').trim());
}

/** The CI-Portal client this app signs in as, and the only `aud` accepted by default. */
const DEFAULT_PORTAL_AUDIENCE = 'ci-mentra';
const portalIssuer = normalizeBaseUrl(
  process.env.PORTAL_OIDC_ISSUER,
  'https://hub.ci.computer',
);

/**
 * Whether a CI-Portal token must be signed ML-DSA-65 (post-quantum), here and at the browser sign-in.
 * `PORTAL_ML_DSA_REQUIRED=off` takes Ed25519 again, for a Portal that has no ML-DSA-65 key.
 */
const mlDsaRequired = (process.env.PORTAL_ML_DSA_REQUIRED ?? '').trim().toLowerCase() !== 'off';

/**
 * Accepted `aud` values for a presented CI-Portal token, from a comma-separated
 * list. A list with no entries (unset, empty, or only commas and spaces) means
 * the default rather than an empty list, because an empty list would skip the
 * audience check.
 */
function parseAudience(rawValue: string | undefined): string[] {
  const values = (rawValue ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return values.length > 0 ? values : [DEFAULT_PORTAL_AUDIENCE];
}

/**
 * Ollama base URL, standardized on the CI-Hub inference convention while
 * remaining local-first by default. Resolution order (first non-empty wins):
 *   1. OLLAMA_BASE_URL  — this repo's original var
 *   2. OLLAMA_HOST      — CI-Hub / CI-Server NestJS convention
 *   3. LLM_API_BASE     — CI-Hub bootstrap / CI-Server summary convention (may end in /v1)
 *   4. http://localhost:11434 (host-run Ollama default)
 * In a Hub-managed container the canonical value injected by the Hub is
 * `http://host.docker.internal:11434`.
 */
const ollamaBaseUrl = stripOpenAiSuffix(
  normalizeBaseUrl(
    process.env.OLLAMA_BASE_URL || process.env.OLLAMA_HOST || process.env.LLM_API_BASE,
    'http://localhost:11434',
    'http'
  )
);

/**
 * OpenAI-compatible endpoint of the "backend hermes/openclaw server on CI-Hub".
 * The Hub does not proxy inference; instead it hands each app (slug
 * `hermes-agent` / `openclaw`) an OpenAI-compatible endpoint via
 * `GET /api/inference/apps/<slug>/bootstrap.env`. That dotenv sets
 * `HERMES_OPENAI_BASE_URL`/`HERMES_OPENAI_API_KEY`/`HERMES_DEFAULT_MODEL`
 * (hermes) or `OPENAI_API_BASE`/`OPENAI_API_KEY`/`DEFAULT_MODEL` (openclaw).
 * `src/hub/inference-bootstrap.ts` fetches those and republishes them as the
 * canonical `HUB_LLM_*` vars, which we read here.
 */
const hubBackendBaseUrl = stripOpenAiSuffix(
  normalizeBaseUrl(
    process.env.HERMES_OPENAI_BASE_URL ||
      process.env.OPENAI_API_BASE ||
      process.env.HUB_LLM_BASE_URL ||
      // Injected directly by the Hub for a marketplace install (hub_integration.inference).
      process.env.LLM_API_BASE,
    '',
    'http'
  )
);

export const config = {
  facade: {
    port: parseInt(process.env.FACADE_PORT || '8080'),
    apiKey: process.env.FACADE_API_KEY || '',
  },
  /**
   * Authentication for the OpenAI-compatible facade.
   * - `portal`: resource-server validation of a *presented* CI-Portal JWT
   *   (JWKS + iss/aud/exp checks), mirroring CI-Server's PortalTokenService.
   * - `oidc`: the interactive Authorization Code + PKCE login flow (browser
   *   sign-in via CI-Portal), mirroring CI-Import-Tools. Establishes a
   *   server-side session; the session cookie also authorizes the facade.
   * - The static `facade.apiKey` remains a fallback for machine/dev clients.
   */
  auth: {
    /**
     * Owner allowlist — WHO may use this appliance, as opposed to WHO CAN LOG IN.
     *
     * A valid CI-Portal login only proves the caller has *a* Portal account; it
     * says nothing about whether they own THIS pair of glasses. Any Portal user
     * can sign in to the public `ci-mentra` client, so without this list any
     * Portal user who reaches the box gets full read/write on the wearer's
     * private memory. Entries are matched case-insensitively against the session
     * user's `email` or `sub`.
     *
     * The companion API and the OpenAI facade both check it (`auth/owners.ts`).
     * Empty (the default): Portal identities are denied until an owner is set.
     * A configured static facade key remains a separate service credential.
     */
    owners: (process.env.MENTRA_ALLOWED_USERS || '')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean),
    portal: {
      enabled: isTruthy(process.env.PORTAL_OIDC_ENABLED),
      // Expected `iss` claim. CI-Portal (better-auth) serves discovery under
      // `/api/auth` but signs the `iss` as the BARE ORIGIN — do not add /api/auth.
      issuer: portalIssuer,
      // Derive both endpoints from the paired Hub's issuer unless individually overridden.
      jwksUri: normalizeBaseUrl(process.env.PORTAL_OIDC_JWKS_URI, `${portalIssuer}/api/auth/jwks`, 'https'),
      // `aud` on a Portal token is the client it was issued to. Only this app's
      // own client is accepted by default: a token Portal issued to another app,
      // such as a Hub or a Companion Memory, belongs to that app. List another
      // client id only for a client that is meant to call this appliance.
      audience: parseAudience(process.env.PORTAL_OIDC_AUDIENCE),
      mlDsaRequired,
    },
    oidc: {
      enabled: isTruthy(process.env.MENTRA_OIDC_ENABLED),
      // Discovery base URL (includes /api/auth); discovery appends
      // /.well-known/openid-configuration and reads all endpoints from it.
      issuer: normalizeBaseUrl(process.env.MENTRA_OIDC_ISSUER, `${portalIssuer}/api/auth`, 'https'),
      // Public PKCE client id. CI-Portal registers `ci-mentra` for this app.
      clientId: process.env.MENTRA_OIDC_CLIENT_ID || DEFAULT_PORTAL_AUDIENCE,
      clientSecret: process.env.MENTRA_OIDC_CLIENT_SECRET || '',
      scopes: process.env.MENTRA_OIDC_SCOPES || 'openid profile email offline_access',
      mlDsaRequired,
      // Optional explicit redirect URI; otherwise derived from the request as
      // `${proto}://${host}/api/auth/callback`.
      redirectUri: process.env.MENTRA_OIDC_REDIRECT_URI || '',
      providerName: process.env.MENTRA_OIDC_PROVIDER_NAME || 'Companion Intelligence',
      postLogoutRedirectUri: process.env.MENTRA_OIDC_POST_LOGOUT_REDIRECT_URI || '',
      // Signs the tx + session cookies. Empty = a random per-boot secret
      // (sessions won't survive a restart); set it in production.
      sessionSecret: process.env.MENTRA_SESSION_SECRET || '',
      sessionTtlMs: parseInt(process.env.MENTRA_SESSION_TTL_MS || String(30 * 24 * 60 * 60 * 1000)),
    },
  },
  providers: {
    default: process.env.DEFAULT_PROVIDER || 'ollama',
    ollama: {
      baseUrl: ollamaBaseUrl,
      // Ollama ignores the key, but the Hub/CI-Server convention always sends a
      // non-empty bearer (`ollama`) so OpenAI-compatible clients don't choke.
      apiKey: process.env.OLLAMA_API_KEY || process.env.LLM_API_KEY || 'ollama',
      defaultModel: process.env.LLM_DEFAULT_CHAT_MODEL || process.env.OLLAMA_DEFAULT_MODEL || 'llama3.2',
    },
    vllm: { baseUrl: normalizeBaseUrl(process.env.VLLM_BASE_URL, 'http://localhost:8000', 'http') },
    openai: { apiKey: process.env.OPENAI_API_KEY || '', baseUrl: normalizeBaseUrl(process.env.OPENAI_BASE_URL, 'https://api.openai.com', 'https') },
    // The Hub-backed hermes/openclaw agent, exposed as an OpenAI-compatible provider.
    // The Hub bootstrap normalizes openclaw's OPENAI_API_KEY into HERMES_OPENAI_API_KEY,
    // so we don't read the generic OPENAI_API_KEY here (that drives the openai provider).
    hermes: {
      baseUrl: hubBackendBaseUrl,
      apiKey: process.env.HERMES_OPENAI_API_KEY || process.env.HUB_LLM_API_KEY || process.env.LLM_API_KEY || 'ollama',
      defaultModel:
        process.env.HERMES_DEFAULT_MODEL || process.env.HUB_LLM_MODEL || process.env.LLM_DEFAULT_CHAT_MODEL || '',
    },
  },
  /**
   * CI-Hub integration. On startup (when `bootstrap` is enabled) CI-Mentra
   * fetches its inference credentials from the Hub the same way the
   * hermes-agent / openclaw marketplace apps do, so all three share one
   * standardized backend. Discovery is fail-open.
   */
  hub: {
    url: resolveHubUrl(),
    // Which Hub app slug's inference credentials to adopt: ci-mentra | hermes-agent | openclaw
    appSlug: process.env.HUB_APP_SLUG || DEFAULT_HUB_APP_SLUG,
    bootstrap: isTruthy(process.env.HUB_INFERENCE_BOOTSTRAP),
  },
  /**
   * Companion Memory (CI-Server). The memory-scoped routes are `x-api-key`
   * guarded (NOT Portal OIDC), so this needs a CI-Server memory key — the same
   * `CI_SERVER_TOKEN` the Hermes/OpenClaw plugins use. All calls are fail-open.
   */
  memory: {
    enabled: isTruthy(process.env.MENTRA_MEMORY_ENABLED),
    baseUrl: normalizeBaseUrl(process.env.CI_SERVER_URL, 'http://ci-server:8642', 'http'),
    apiKey: process.env.CI_SERVER_MEMORY_KEY || process.env.CI_SERVER_TOKEN || '',
    platform: process.env.MENTRA_MEMORY_PLATFORM || 'mentra',
    // CI-Server's recallSchema accepts 1–20; clamped again per call in companion-memory.
    recallMaxResults: parseInt(process.env.MENTRA_MEMORY_RECALL_MAX || '6'),
    /**
     * Path prefix in front of `/memory/{context,recall,turn,write}`.
     *
     * CI-Server's NestJS app has no global `/api` prefix itself (its
     * `MemoryController` mounts bare at `/memory`); the prefix only exists on
     * the gateway/reverse-proxy in front of it (see
     * `infrastructure/gateway/nginx.conf`'s `location /api/ { rewrite ^/api/(.*)$
     * /$1 break; }`). So the correct value depends on what `CI_SERVER_URL`
     * actually points at:
     *   - the gateway / a Hub-fronted origin → `/api` (default, matches the
     *     platform convention every other client uses)
     *   - the raw CI-Server API container directly → '' (empty)
     * CI-Even-Realities' agent-hub hits the same fork and made it configurable
     * for the same reason — mirrored here rather than hardcoded.
     */
    pathPrefix: process.env.CI_SERVER_MEMORY_PATH_PREFIX ?? '/api',
  },
  /** The assistant persona + short-term (in-session) memory settings. */
  agent: {
    persona:
      process.env.MENTRA_PERSONA ||
      'You are Companion, a warm, concise personal assistant on smart glasses. Use the provided memory and context to personalize answers. Keep spoken replies to 1-3 sentences unless asked for detail.',
    language: process.env.MENTRA_LANGUAGE || 'en-US',
    maxHistoryTurns: parseInt(process.env.MENTRA_MAX_HISTORY_TURNS || '8'),
  },
  /** Glasses capture for the phone app. */
  companion: {
    /** Where photos the glasses upload are kept. Mount a volume at this path in Docker. */
    photoDir: process.env.COMPANION_PHOTO_DIR || './data/companion-photos',
  },
  /** Dev-only conveniences. Never enable in production. */
  dev: {
    // Lets the companion UI + BFF work without a login (local development only).
    allowAnonymous: isTruthy(process.env.MENTRA_DEV_ALLOW_ANONYMOUS),
  },
  database: { url: process.env.DATABASE_URL || 'postgresql://postgres:postgres@localhost:5432/mentra' },
  redis: { url: process.env.REDIS_URL || 'redis://localhost:6379' },
  audio: {
    baseUrl: process.env.AUDIO_BASE_URL || 'http://localhost:8080',
    ttsProvider: process.env.TTS_PROVIDER || 'mentra',
    elevenlabsApiKey: process.env.ELEVENLABS_API_KEY || '',
    elevenlabsDefaultVoiceId: process.env.ELEVENLABS_DEFAULT_VOICE_ID || '21m00Tcm4TlvDq8ikWAM',
  },
  rateLimit: {
    rpm: parseInt(process.env.RATE_LIMIT_RPM || '60'),
    tpm: parseInt(process.env.RATE_LIMIT_TPM || '100000'),
  },
};
