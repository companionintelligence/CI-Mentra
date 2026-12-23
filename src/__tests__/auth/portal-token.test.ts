// Real jose, except createRemoteJWKSet is replaced with a local key set that
// holds our generated Ed25519 key and Portal's ML-DSA-65 test key — so jwtVerify
// and the noble path run for real (signature + iss/aud/exp checks) without any
// network fetch.
jest.mock('jose', () => {
  const actual = jest.requireActual('jose');
  return { __esModule: true, ...actual, createRemoteJWKSet: jest.fn() };
});

const mockConfig = {
  auth: {
    portal: {
      enabled: true,
      issuer: 'https://hub.ci.computer/api/auth',
      jwksUri: 'https://hub.ci.computer/api/auth/jwks',
      // The default config.ts produces when PORTAL_OIDC_AUDIENCE is unset.
      audience: ['ci-mentra'] as string[],
      mlDsaRequired: true,
    },
  },
};
jest.mock('../../config', () => ({ config: mockConfig }));

import * as jose from 'jose';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { verifyPortalToken, isPortalAuthEnabled } from '../../auth/portal-token.ts';
import portalVector from './fixtures/portal-ml-dsa-65-token.json';

let privateKey: jose.KeyLike;

// Portal's ML-DSA-65 test key: the vector in fixtures/ was signed from this seed.
const mlDsa = ml_dsa65.keygen(new Uint8Array(32).fill(1));

function mintMlDsaToken(payload: Record<string, unknown>, kid = portalVector.kid): string {
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const input = `${b64({ alg: 'ML-DSA-65', kid })}.${b64(payload)}`;
  return `${input}.${Buffer.from(ml_dsa65.sign(Buffer.from(input, 'ascii'), mlDsa.secretKey)).toString('base64url')}`;
}

const mlDsaClaims = (extra: Record<string, unknown> = {}) => ({
  iss: mockConfig.auth.portal.issuer,
  aud: 'ci-mentra',
  sub: 'user-pq',
  email: 'liam@ci.com',
  iat: Math.floor(Date.now() / 1000),
  exp: Math.floor(Date.now() / 1000) + 300,
  ...extra,
});

async function mintToken(overrides: {
  issuer?: string;
  audience?: string;
  subject?: string;
  email?: string;
  expiresIn?: string;
} = {}): Promise<string> {
  return new jose.SignJWT({ email: overrides.email ?? 'liam@companionintelligence.com', name: 'Liam' })
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuer(overrides.issuer ?? mockConfig.auth.portal.issuer)
    .setAudience(overrides.audience ?? 'ci-mentra')
    .setSubject(overrides.subject ?? 'user-abc')
    .setIssuedAt()
    .setExpirationTime(overrides.expiresIn ?? '5m')
    .sign(privateKey);
}

beforeAll(async () => {
  const pair = await jose.generateKeyPair('EdDSA', { crv: 'Ed25519' });
  privateKey = pair.privateKey;
  // Portal's JWKS as it is once it has an ML-DSA key: the Ed25519 key and an AKP key side by side.
  const keySet: jose.JSONWebKeySet = {
    keys: [
      { ...(await jose.exportJWK(pair.publicKey)), alg: 'EdDSA', kid: 'ed-1' },
      { kty: 'AKP', alg: 'ML-DSA-65', kid: portalVector.kid, pub: Buffer.from(mlDsa.publicKey).toString('base64url') } as jose.JWK,
    ],
  };
  // The shape of jose's remote key set: the getter jwtVerify calls, plus the cache the noble path reads.
  const local = jose.createLocalJWKSet(keySet);
  const remote = Object.assign((header: jose.JWSHeaderParameters, token: jose.FlattenedJWSInput) => local(header, token), {
    jwks: () => keySet,
    reload: async () => undefined,
    fresh: true,
    coolingDown: false,
    reloading: false,
  });
  (jose.createRemoteJWKSet as jest.Mock).mockReturnValue(remote);
});

beforeEach(() => {
  mockConfig.auth.portal.enabled = true;
  mockConfig.auth.portal.issuer = 'https://hub.ci.computer/api/auth';
  mockConfig.auth.portal.audience = ['ci-mentra'];
  mockConfig.auth.portal.mlDsaRequired = true;
});

// PORTAL_ML_DSA_REQUIRED=off, the only setting that takes Ed25519.
describe('verifyPortalToken with Ed25519 accepted', () => {
  beforeEach(() => {
    mockConfig.auth.portal.mlDsaRequired = false;
  });

  it('reports enabled state from config', () => {
    expect(isPortalAuthEnabled()).toBe(true);
    mockConfig.auth.portal.enabled = false;
    expect(isPortalAuthEnabled()).toBe(false);
  });

  it('returns null when Portal auth is disabled', async () => {
    mockConfig.auth.portal.enabled = false;
    const token = await mintToken();
    expect(await verifyPortalToken(token)).toBeNull();
  });

  it('verifies a valid EdDSA token and maps identity claims', async () => {
    const token = await mintToken({ subject: 'user-abc', email: 'liam@ci.com' });
    const identity = await verifyPortalToken(token);

    expect(identity).not.toBeNull();
    expect(identity!.subject).toBe('user-abc');
    expect(identity!.email).toBe('liam@ci.com');
    expect(identity!.tenantId).toBe('liam@ci.com'); // email preferred as tenant key
    expect(identity!.clientId).toBe('ci-mentra');
  });

  it('rejects a malformed token', async () => {
    expect(await verifyPortalToken('not-a-jwt')).toBeNull();
  });

  it('rejects a token with the wrong issuer', async () => {
    const token = await mintToken({ issuer: 'https://evil.example/api/auth' });
    expect(await verifyPortalToken(token)).toBeNull();
  });

  it('rejects a token whose audience is not in the allowlist', async () => {
    const token = await mintToken({ audience: 'some-other-client' });
    expect(await verifyPortalToken(token)).toBeNull();
  });

  // Portal signs every client's id_token with the same key, so only `aud` tells a
  // token issued to this app apart from one issued to another first-party app.
  it.each(['ci-hub', 'ci-server', 'ci-import-tools'])(
    'rejects a token Portal issued to another client (%s) under the default audience',
    async (otherClient) => {
      const token = await mintToken({ audience: otherClient, email: 'liam@ci.com' });
      expect(await verifyPortalToken(token)).toBeNull();
    }
  );

  it('accepts another client only when the operator lists it', async () => {
    mockConfig.auth.portal.audience = ['ci-mentra', 'ci-server'];
    const identity = await verifyPortalToken(await mintToken({ audience: 'ci-server' }));
    expect(identity?.clientId).toBe('ci-server');
  });

  it('refuses every token when no audience is configured, rather than skipping the check', async () => {
    mockConfig.auth.portal.audience = [];
    expect(await verifyPortalToken(await mintToken())).toBeNull();
    expect(await verifyPortalToken(await mintToken({ audience: 'ci-hub' }))).toBeNull();
  });

  it('rejects an expired token', async () => {
    const token = await mintToken({ expiresIn: '-1m' });
    expect(await verifyPortalToken(token)).toBeNull();
  });
});

describe('verifyPortalToken with ML-DSA-65 (Companion Hub ADR 004)', () => {
  it('refuses a good Ed25519 token', async () => {
    expect(await verifyPortalToken(await mintToken())).toBeNull();
    mockConfig.auth.portal.mlDsaRequired = false;
    expect(await verifyPortalToken(await mintToken())).not.toBeNull();
  });

  it('verifies the token Portal’s own signer made (fixtures/portal-ml-dsa-65-token.json)', async () => {
    mockConfig.auth.portal.issuer = 'https://hub.test';
    mockConfig.auth.portal.audience = ['ci-server'];
    const identity = await verifyPortalToken(portalVector.token);
    expect(identity?.subject).toBe('portal-sub-1');
    expect(identity?.clientId).toBe('ci-server');
  });

  it('verifies an ML-DSA-65 token for this app and maps identity claims', async () => {
    const identity = await verifyPortalToken(mintMlDsaToken(mlDsaClaims()));
    expect(identity).toMatchObject({ subject: 'user-pq', email: 'liam@ci.com', clientId: 'ci-mentra' });
  });

  it('rejects a tampered ML-DSA-65 token', async () => {
    const [header, , signature] = mintMlDsaToken(mlDsaClaims()).split('.');
    const payload = Buffer.from(JSON.stringify(mlDsaClaims({ sub: 'someone-else' }))).toString('base64url');
    expect(await verifyPortalToken(`${header}.${payload}.${signature}`)).toBeNull();
  });

  it('rejects an ML-DSA-65 token whose kid is not in the key set', async () => {
    expect(await verifyPortalToken(mintMlDsaToken(mlDsaClaims(), 'unknown-kid'))).toBeNull();
  });

  it('rejects an expired ML-DSA-65 token', async () => {
    const past = Math.floor(Date.now() / 1000) - 600;
    expect(await verifyPortalToken(mintMlDsaToken(mlDsaClaims({ iat: past, exp: past + 60 })))).toBeNull();
  });

  it('rejects an ML-DSA-65 token for another client', async () => {
    expect(await verifyPortalToken(mintMlDsaToken(mlDsaClaims({ aud: 'ci-hub' })))).toBeNull();
  });

  it('rejects an ML-DSA-65 token from another issuer', async () => {
    expect(await verifyPortalToken(mintMlDsaToken(mlDsaClaims({ iss: 'https://evil.example/api/auth' })))).toBeNull();
  });
});
