import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { config } from '../config.ts';
import { MlDsaRequiredError, PORTAL_ML_DSA_ALG, portalTokenAlg, verifyPortalMlDsaJwt } from './portal-ml-dsa.ts';
import pino from 'pino';

const logger = pino({ name: 'portal-oidc' });

/**
 * Identity resolved from a verified CI-Portal (better-auth) OIDC token.
 */
export interface PortalIdentity {
  subject: string;
  email?: string;
  name?: string;
  /** Stable per-user tenant key (email if present, else subject). */
  tenantId: string;
  /** OAuth client the token was minted for (from `azp`/`aud`). */
  clientId?: string;
  claims: JWTPayload;
}

type RemoteJwks = ReturnType<typeof createRemoteJWKSet>;

// Cache the remote JWKS across requests; rebuild only if the URI changes.
let cachedJwks: RemoteJwks | undefined;
let cachedJwksUri: string | undefined;

function getJwks(jwksUri: string): RemoteJwks {
  if (!cachedJwks || cachedJwksUri !== jwksUri) {
    cachedJwks = createRemoteJWKSet(new URL(jwksUri));
    cachedJwksUri = jwksUri;
  }
  return cachedJwks;
}

export function isPortalAuthEnabled(): boolean {
  return config.auth?.portal?.enabled === true;
}

function extractClientId(payload: JWTPayload): string | undefined {
  if (typeof payload.azp === 'string') return payload.azp;
  if (Array.isArray(payload.aud)) return payload.aud[0];
  if (typeof payload.aud === 'string') return payload.aud;
  return undefined;
}

/**
 * Verify a CI-Portal-issued JWT as a resource server.
 *
 * CI-Portal (better-auth) is the platform identity provider; it signs JWTs with
 * EdDSA (Ed25519), or ML-DSA-65 when the client asked for it, and publishes both
 * keys at `<issuer>/jwks`. An EdDSA token is refused unless the operator turned
 * the requirement off (`mlDsaRequired`). We validate the signature against that JWKS and check
 * `iss`/`aud`/`exp`, mirroring CI-Server's PortalTokenService. Returns `null` for
 * any invalid token (wrong signer, issuer, audience, or expired) so callers can
 * fall through to other auth schemes.
 */
export async function verifyPortalToken(token: string): Promise<PortalIdentity | null> {
  const portal = config.auth?.portal;
  if (!portal?.enabled || !token) return null;

  // jwtVerify skips the audience check when it is given no audience, so an empty
  // list refuses every token instead. config.ts never produces one (an empty
  // PORTAL_OIDC_AUDIENCE means `ci-mentra`); this covers a config built another way.
  if (!portal.audience || portal.audience.length === 0) {
    logger.warn('Refusing Portal token: no accepted audience is configured');
    return null;
  }

  try {
    const jwks = getJwks(portal.jwksUri);
    const claims = { issuer: portal.issuer, audience: portal.audience };
    const mlDsa = portalTokenAlg(token) === PORTAL_ML_DSA_ALG;
    if (!mlDsa && portal.mlDsaRequired) throw new MlDsaRequiredError();
    // jose 5 cannot check ML-DSA-65, so those tokens go to noble, with the same key set.
    const { payload } = mlDsa
      ? await verifyPortalMlDsaJwt(token, jwks, claims)
      : await jwtVerify(token, jwks, { ...claims, algorithms: ['EdDSA'] });

    const email = typeof payload.email === 'string' ? payload.email : undefined;
    const name = typeof payload.name === 'string' ? payload.name : undefined;
    const subject = typeof payload.sub === 'string' ? payload.sub : '';

    return {
      subject,
      email,
      name,
      tenantId: email || subject || 'portal',
      clientId: extractClientId(payload),
      claims: payload,
    };
  } catch (err) {
    logger.debug({ err: (err as Error).message }, 'Portal token verification failed');
    return null;
  }
}
