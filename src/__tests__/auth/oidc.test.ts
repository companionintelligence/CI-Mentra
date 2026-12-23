// Real jose, except createRemoteJWKSet, which verifyIdToken's tests replace with a local key set.
jest.mock('jose', () => {
  const actual = jest.requireActual('jose');
  return { __esModule: true, ...actual, createRemoteJWKSet: jest.fn() };
});

import crypto from 'node:crypto';
import * as jose from 'jose';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import {
  base64url,
  pkcePair,
  randomToken,
  authorizationUrl,
  exchangeCode,
  refreshTokens,
  verifyIdToken,
  toUserClaims,
  endSessionUrl,
  type Discovery,
  type OidcConfig,
} from '../../auth/oidc.ts';

const DOC: Discovery = {
  issuer: 'https://hub.companionintelligence.com',
  authorization_endpoint: 'https://hub.companionintelligence.com/api/auth/oauth2/authorize',
  token_endpoint: 'https://hub.companionintelligence.com/api/auth/oauth2/token',
  userinfo_endpoint: 'https://hub.companionintelligence.com/api/auth/oauth2/userinfo',
  jwks_uri: 'https://hub.companionintelligence.com/api/auth/jwks',
  end_session_endpoint: 'https://hub.companionintelligence.com/api/auth/oauth2/endsession',
};

const CFG: OidcConfig = {
  issuer: 'https://hub.companionintelligence.com/api/auth',
  clientId: 'ci-mentra',
  scopes: 'openid profile email offline_access',
  mlDsaRequired: true,
};

describe('pkce + tokens', () => {
  it('produces a valid S256 challenge for the verifier', () => {
    const { verifier, challenge } = pkcePair();
    const expected = base64url(crypto.createHash('sha256').update(verifier).digest());
    expect(challenge).toBe(expected);
    // base64url: no +/=/ characters
    expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('generates distinct high-entropy tokens', () => {
    expect(randomToken(24)).not.toBe(randomToken(24));
  });
});

describe('authorizationUrl', () => {
  it('builds a spec-compliant Authorization Code + PKCE URL', () => {
    const url = new URL(
      authorizationUrl(DOC, CFG, {
        redirectUri: 'http://localhost:8080/api/auth/callback',
        state: 'st-1',
        nonce: 'no-1',
        codeChallenge: 'cc-1',
      })
    );

    expect(url.origin + url.pathname).toBe(DOC.authorization_endpoint);
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('ci-mentra');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:8080/api/auth/callback');
    expect(url.searchParams.get('scope')).toBe('openid profile email offline_access');
    expect(url.searchParams.get('state')).toBe('st-1');
    expect(url.searchParams.get('nonce')).toBe('no-1');
    expect(url.searchParams.get('code_challenge')).toBe('cc-1');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });
});

// This server checks its own id_token and accepts ML-DSA-65, so it asks Portal for it on the code
// exchange and on every refresh (Companion Hub ADR 004, rule 1 of decision 3).
describe('token requests', () => {
  const realFetch = global.fetch;
  let bodies: URLSearchParams[];

  beforeEach(() => {
    bodies = [];
    global.fetch = jest.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(new URLSearchParams(String(init?.body)));
      return new Response(JSON.stringify({ access_token: 'at' }), { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = realFetch;
  });

  it('asks for ML-DSA-65 on the code exchange and on a refresh', async () => {
    await exchangeCode(DOC, CFG, { code: 'c', redirectUri: 'http://localhost:8080/api/auth/callback', codeVerifier: 'v' });
    await refreshTokens(DOC, CFG, 'rt');

    expect(bodies.map((body) => body.get('grant_type'))).toEqual(['authorization_code', 'refresh_token']);
    for (const body of bodies) expect(body.get('ci_token_alg')).toBe('ML-DSA-65');
  });
});

describe('verifyIdToken', () => {
  // Portal's ML-DSA-65 test key (seed of 32 bytes of 0x01), published as Portal publishes it.
  const key = ml_dsa65.keygen(new Uint8Array(32).fill(1));
  const keySet = {
    keys: [{ kty: 'AKP', alg: 'ML-DSA-65', kid: 'pq-1', pub: Buffer.from(key.publicKey).toString('base64url') }],
  };
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const idToken = (claims: Record<string, unknown>) => {
    const input = `${b64({ alg: 'ML-DSA-65', kid: 'pq-1' })}.${b64(claims)}`;
    return `${input}.${Buffer.from(ml_dsa65.sign(Buffer.from(input, 'ascii'), key.secretKey)).toString('base64url')}`;
  };
  const claims = (extra: Record<string, unknown> = {}) => ({
    iss: DOC.issuer,
    aud: 'ci-mentra',
    sub: 'u1',
    nonce: 'n-1',
    exp: Math.floor(Date.now() / 1000) + 300,
    ...extra,
  });
  const doc = DOC;

  beforeAll(() => {
    // The shape of jose's remote key set, serving this key set without a network fetch.
    const local = jose.createLocalJWKSet(keySet as jose.JSONWebKeySet);
    (jose.createRemoteJWKSet as jest.Mock).mockReturnValue(
      Object.assign((header: jose.JWSHeaderParameters, token: jose.FlattenedJWSInput) => local(header, token), {
        jwks: () => keySet,
        reload: async () => undefined,
        fresh: true,
        coolingDown: false,
        reloading: false,
      }),
    );
  });

  it('verifies an ML-DSA-65 id_token and its nonce', async () => {
    const payload = await verifyIdToken(doc, CFG, idToken(claims()), 'n-1');
    expect(payload.sub).toBe('u1');
  });

  it('refuses an ML-DSA-65 id_token for another client or with another nonce', async () => {
    await expect(verifyIdToken(doc, CFG, idToken(claims({ aud: 'ci-hub' })), 'n-1')).rejects.toThrow();
    await expect(verifyIdToken(doc, CFG, idToken(claims()), 'n-2')).rejects.toThrow(/nonce/);
  });
});

describe('verifyIdToken with an Ed25519 id_token', () => {
  it('refuses it, and takes it when ML-DSA-65 is not required', async () => {
    const pair = await jose.generateKeyPair('EdDSA', { crv: 'Ed25519' });
    const local = jose.createLocalJWKSet({ keys: [{ ...(await jose.exportJWK(pair.publicKey)), alg: 'EdDSA', kid: 'ed-1' }] });
    (jose.createRemoteJWKSet as jest.Mock).mockReturnValue(local);
    const doc = { ...DOC, jwks_uri: `${DOC.jwks_uri}?ed25519` };
    const token = await new jose.SignJWT({ nonce: 'n-1' })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'ed-1' })
      .setIssuer(DOC.issuer)
      .setAudience('ci-mentra')
      .setSubject('u1')
      .setExpirationTime('5m')
      .sign(pair.privateKey);

    await expect(verifyIdToken(doc, CFG, token, 'n-1')).rejects.toThrow(/PORTAL_ML_DSA_REQUIRED=off/);
    await expect(verifyIdToken(doc, { ...CFG, mlDsaRequired: false }, token, 'n-1')).resolves.toMatchObject({ sub: 'u1' });
  });
});

describe('toUserClaims', () => {
  it('maps name/email/picture and falls back to given+family name', () => {
    expect(toUserClaims({ sub: 'u1', name: 'Liam B', email: 'l@ci.com', picture: 'p' })).toEqual({
      sub: 'u1',
      name: 'Liam B',
      email: 'l@ci.com',
      picture: 'p',
    });
    expect(toUserClaims({ sub: 'u2', given_name: 'Liam', family_name: 'Broza' }).name).toBe('Liam Broza');
    expect(toUserClaims({ sub: 'u3', preferred_username: 'liam' }).name).toBe('liam');
  });
});

describe('endSessionUrl', () => {
  it('builds an RP-initiated logout URL with hints', () => {
    const url = new URL(
      endSessionUrl(DOC, { idTokenHint: 'idtok', postLogoutRedirectUri: 'http://localhost:8080/' })!
    );
    expect(url.origin + url.pathname).toBe(DOC.end_session_endpoint);
    expect(url.searchParams.get('id_token_hint')).toBe('idtok');
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe('http://localhost:8080/');
  });

  it('returns undefined when the provider has no end_session_endpoint', () => {
    const { end_session_endpoint, ...doc } = DOC;
    void end_session_endpoint;
    expect(endSessionUrl(doc as Discovery, { idTokenHint: 'x' })).toBeUndefined();
  });
});
