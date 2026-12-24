// Which signature the app asks CI-Portal for: ML-DSA-65 (post-quantum) when the appliance accepts it,
// Ed25519 otherwise. This is decision 6 of Companion Hub ADR 004 ("A post-quantum signature on Portal
// login tokens"), with the CI-Mentra server, the one program that checks this app's token, in the place
// of a Memory.
import { createCompanionApi } from './api';

/** The JWS `alg` of Portal's post-quantum tokens, and the value of `ci_token_alg` that asks for one. */
export const ML_DSA_ALG = 'ML-DSA-65';

/** How long to wait for the appliance's status before signing in with Ed25519. */
export const STATUS_TIMEOUT_MS = 3_000;

/** How long an appliance that refused an ML-DSA-65 token gets Ed25519 tokens before the app asks again. */
export const ED25519_ONLY_MS = 24 * 60 * 60 * 1000;

/** Appliance origin → epoch milliseconds until which the app asks for Ed25519 tokens only. */
export type Ed25519OnlyUntil = Record<string, number>;

/** The token-request parameter that asks Portal for ML-DSA-65, or none. */
export function tokenAlgParams(askMlDsa: boolean): Record<string, string> {
  return askMlDsa ? { ci_token_alg: ML_DSA_ALG } : {};
}

/** The `alg` in a JWT's header, or null when the token has no readable header. */
export function tokenAlg(token: string): string | null {
  const [segment] = token.split('.');
  if (!segment || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    return null;
  }
  try {
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(segment.length / 4) * 4, '=');
    const header = JSON.parse(atob(base64)) as { alg?: unknown };
    return typeof header?.alg === 'string' ? header.alg : null;
  } catch {
    return null;
  }
}

/** What an appliance says about ML-DSA-65: the only signature it takes, one of them, or not listed. */
export type MlDsaSupport = 'required' | 'accepted' | 'none';

/**
 * What the appliance's `GET /api/companion/status` says in `portalTokenAlgs`. Any failure, a timeout, or a
 * server that does not report the field means 'none': sign-in goes on with Ed25519.
 */
export async function applianceMlDsaSupport(baseUrl: string, fetchImpl?: typeof fetch): Promise<MlDsaSupport> {
  try {
    const status = await createCompanionApi({ baseUrl, fetch: fetchImpl, timeoutMs: STATUS_TIMEOUT_MS }).status();
    const algs: unknown[] = Array.isArray(status.portalTokenAlgs) ? status.portalTokenAlgs : [];
    if (!algs.includes(ML_DSA_ALG)) return 'none';
    return algs.includes('EdDSA') ? 'accepted' : 'required';
  } catch {
    return 'none';
  }
}

/** The saved Ed25519-only appliances, keeping only well-formed entries. */
export function parseEd25519Only(raw: unknown): Ed25519OnlyUntil {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(
      (entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]),
    ),
  );
}
