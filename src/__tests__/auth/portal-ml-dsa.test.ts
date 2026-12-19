import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import type { JSONWebKeySet, JWK } from 'jose';
import {
  PORTAL_ML_DSA_ALG,
  portalTokenAlg,
  verifyPortalMlDsaJwt,
  type PortalKeySource,
} from '../../auth/portal-ml-dsa.ts';
import portalVector from './fixtures/portal-ml-dsa-65-token.json';

// The vector was signed by Portal's own code from a seed of 32 bytes of 0x01; see its `source`.
const ISSUER = 'https://hub.test';
const OPTIONS = { issuer: ISSUER, audience: ['ci-mentra'] };

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);

function keyFromSeed(byte: number) {
  const { publicKey, secretKey } = ml_dsa65.keygen(new Uint8Array(32).fill(byte));
  return { publicKey, sign: (message: Uint8Array) => ml_dsa65.sign(message, secretKey) };
}

const portalKey = keyFromSeed(1);
const otherKey = keyFromSeed(2);

const jwk = (key: { publicKey: Uint8Array }, kid = 'pq-1'): JWK =>
  ({ kty: 'AKP', alg: PORTAL_ML_DSA_ALG, kid, pub: Buffer.from(key.publicKey).toString('base64url') }) as JWK;

const claims = (extra: Record<string, unknown> = {}) => ({
  iss: ISSUER,
  aud: 'ci-mentra',
  sub: 'portal-sub-1',
  iat: now(),
  exp: now() + 3600,
  ...extra,
});

function sign(payload: Record<string, unknown>, { key = portalKey, kid = 'pq-1' } = {}) {
  const input = `${b64({ alg: PORTAL_ML_DSA_ALG, kid })}.${b64(payload)}`;
  return `${input}.${Buffer.from(key.sign(Buffer.from(input, 'ascii'))).toString('base64url')}`;
}

/** A key source like jose's remote set: `sets` are what each successive reload fetches. */
function source(sets: JSONWebKeySet[], { coolingDown = false } = {}) {
  let current: JSONWebKeySet | undefined = sets[0];
  let next = 1;
  const reload = jest.fn(async () => {
    current = sets[Math.min(next, sets.length - 1)];
    next += 1;
  });
  return { jwks: () => current, reload, fresh: true, coolingDown } satisfies PortalKeySource;
}

const keySet = (...keys: JWK[]): JSONWebKeySet => ({ keys });

describe('verifyPortalMlDsaJwt', () => {
  it('verifies a token made by Portal’s own signer (fixtures/portal-ml-dsa-65-token.json)', async () => {
    const { payload } = await verifyPortalMlDsaJwt(
      portalVector.token,
      source([keySet(jwk(portalKey, portalVector.kid))]),
      { issuer: ISSUER, audience: ['ci-server'] },
    );
    expect(payload).toMatchObject({ sub: 'portal-sub-1', aud: 'ci-server' });
  });

  it('returns the claims of a token Portal signed', async () => {
    const { payload } = await verifyPortalMlDsaJwt(sign(claims()), source([keySet(jwk(portalKey))]), OPTIONS);
    expect(payload).toMatchObject({ iss: ISSUER, sub: 'portal-sub-1' });
  });

  it('refuses a tampered payload', async () => {
    const [header, , signature] = sign(claims()).split('.');
    const forged = `${header}.${b64(claims({ sub: 'someone-else' }))}.${signature}`;
    await expect(verifyPortalMlDsaJwt(forged, source([keySet(jwk(portalKey))]), OPTIONS)).rejects.toThrow(
      /signature verification failed/,
    );
  });

  it('refuses a token signed by another key under the same kid', async () => {
    const token = sign(claims(), { key: otherKey });
    await expect(verifyPortalMlDsaJwt(token, source([keySet(jwk(portalKey))]), OPTIONS)).rejects.toThrow(
      /signature verification failed/,
    );
  });

  it('refuses a kid the key set does not have, after fetching it once more', async () => {
    const keys = source([keySet(jwk(portalKey))]);
    await expect(verifyPortalMlDsaJwt(sign(claims(), { kid: 'unknown' }), keys, OPTIONS)).rejects.toThrow(
      /no applicable key/,
    );
    expect(keys.reload).toHaveBeenCalledTimes(1);
  });

  it('uses a key that appears when the key set is fetched again', async () => {
    const keys = source([keySet(jwk(portalKey)), keySet(jwk(portalKey), jwk(otherKey, 'pq-2'))]);
    const { payload } = await verifyPortalMlDsaJwt(sign(claims(), { key: otherKey, kid: 'pq-2' }), keys, OPTIONS);
    expect(payload.sub).toBe('portal-sub-1');
  });

  it('refuses an expired token', async () => {
    const token = sign(claims({ iat: now() - 7200, exp: now() - 3600 }));
    await expect(verifyPortalMlDsaJwt(token, source([keySet(jwk(portalKey))]), OPTIONS)).rejects.toThrow(/"exp"/);
  });

  it.each([
    ['another audience', { aud: 'ci-server' }],
    ['another issuer', { iss: 'https://elsewhere.test' }],
  ])('refuses %s', async (_, extra) => {
    await expect(
      verifyPortalMlDsaJwt(sign(claims(extra)), source([keySet(jwk(portalKey))]), OPTIONS),
    ).rejects.toThrow();
  });

  it('refuses a token whose header names another algorithm', async () => {
    const token = sign(claims()).replace(/^[^.]+/, b64({ alg: 'EdDSA', kid: 'pq-1' }));
    await expect(verifyPortalMlDsaJwt(token, source([keySet(jwk(portalKey))]), OPTIONS)).rejects.toThrow(
      /not allowed/,
    );
  });
});

describe('portalTokenAlg', () => {
  it('reads the header alg, and nothing from a malformed token', () => {
    expect(portalTokenAlg(portalVector.token)).toBe(PORTAL_ML_DSA_ALG);
    expect(portalTokenAlg(`${b64({ alg: 'EdDSA' })}.e30.sig`)).toBe('EdDSA');
    expect(portalTokenAlg('not-a-jwt')).toBeNull();
    expect(portalTokenAlg('')).toBeNull();
  });
});
