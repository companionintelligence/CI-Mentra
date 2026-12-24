const mockSecureEntries = new Map<string, string>();
const mockSaved: { ed25519Only: unknown } = { ed25519Only: null };
const mockFetchDiscovery = jest.fn(async (url: string) => ({ authorizationEndpoint: `${url}/authorize` }));
const mockRefresh = jest.fn(async (_config?: unknown) => ({ accessToken: 'renewed', expiresIn: 3600 }));
const mockExchange = jest.fn(async (_config?: unknown) => ({ accessToken: 'new-token', refreshToken: 'refresh', expiresIn: 3600 }));

jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 1,
  getItemAsync: jest.fn(async (key: string) => mockSecureEntries.get(key) ?? null),
  setItemAsync: jest.fn(async (key: string, value: string) => { mockSecureEntries.set(key, value); }),
  deleteItemAsync: jest.fn(async (key: string) => { mockSecureEntries.delete(key); }),
}));

jest.mock('expo-web-browser', () => ({ maybeCompleteAuthSession: jest.fn() }));

jest.mock('expo-auth-session', () => ({
  fetchDiscoveryAsync: (url: string) => mockFetchDiscovery(url),
  makeRedirectUri: () => 'companion://oidc/callback',
  AuthRequest: class {
    codeVerifier = 'verifier';
    promptAsync = async () => ({ type: 'success', params: { code: 'code' } });
  },
  ResponseType: { Code: 'code' },
  exchangeCodeAsync: (config: unknown) => mockExchange(config),
  refreshAsync: (config: unknown) => mockRefresh(config),
}));

// The Ed25519-only list, saved as a file in the app; here, kept in memory.
jest.mock('./persistence', () => ({
  loadEd25519Only: async () => mockSaved.ed25519Only,
  saveEd25519Only: async (value: unknown) => { mockSaved.ed25519Only = value; },
}));

import { CompanionApiError } from './api';
import {
  callWithToken,
  currentAccessToken,
  resetTokenAlgStateForTests,
  signIn,
  signOut,
} from './auth';
import { ED25519_ONLY_MS, STATUS_TIMEOUT_MS } from './tokenAlg';

const SESSION_KEY = 'companion.portal.session.v2';
const DEFAULT_ISSUER = 'https://hub.ci.computer';
const OTHER_ISSUER = 'https://hub.example.test';
const APPLIANCE = 'https://mentra.example.test';

const jwt = (alg: string, id: string) => `${Buffer.from(JSON.stringify({ alg })).toString('base64url')}.e30.${id}`;
const ML_DSA_TOKEN = jwt('ML-DSA-65', 'pq');
const ED25519_TOKEN = jwt('EdDSA', 'ed');

const mockFetch = jest.fn();
const realFetch = global.fetch;

/** The appliance's status answer: `portalTokenAlgs` as given, or no such field when undefined. */
function statusAnswers(portalTokenAlgs?: string[]) {
  mockFetch.mockImplementation(async () =>
    new Response(JSON.stringify({ authenticated: false, ...(portalTokenAlgs ? { portalTokenAlgs } : {}) }), { status: 200 }));
}

const exchangeParams = (call = 0) => (mockExchange.mock.calls[call][0] as { extraParams: Record<string, string> }).extraParams;
const refreshParams = (call = 0) => (mockRefresh.mock.calls[call][0] as { extraParams?: Record<string, string> }).extraParams;

/** Moves the stored access token close to expiry, so the next currentAccessToken refreshes it. */
function expireSoon() {
  const session = JSON.parse(mockSecureEntries.get(SESSION_KEY)!);
  session.tokens.expiresAt = Date.now() + 100;
  mockSecureEntries.set(SESSION_KEY, JSON.stringify(session));
}

beforeEach(async () => {
  await signOut();
  mockSecureEntries.clear();
  mockSaved.ed25519Only = null;
  resetTokenAlgStateForTests();
  mockFetchDiscovery.mockClear();
  mockExchange.mockReset();
  mockExchange.mockResolvedValue({ accessToken: 'new-token', refreshToken: 'refresh', expiresIn: 3600 });
  mockRefresh.mockReset();
  mockRefresh.mockResolvedValue({ accessToken: 'renewed', expiresIn: 3600 });
  mockFetch.mockReset();
  statusAnswers(undefined);
  global.fetch = mockFetch as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = realFetch;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('discovers and saves a session for the selected Portal only', async () => {
  await signIn(OTHER_ISSUER);

  expect(mockFetchDiscovery).toHaveBeenCalledWith(`${OTHER_ISSUER}/api/auth`);
  expect(await currentAccessToken(OTHER_ISSUER)).toBe('new-token');
  expect(await currentAccessToken(DEFAULT_ISSUER)).toBeNull();
  expect(JSON.parse(mockSecureEntries.get(SESSION_KEY)!).issuer).toBe(OTHER_ISSUER);
});

it('never reuses issuerless tokens from an older phone build', async () => {
  mockSecureEntries.set('companion.portal.accessToken', 'old-token');
  mockSecureEntries.set('companion.portal.expiresAt', String(Date.now() + 3_600_000));

  expect(await currentAccessToken(DEFAULT_ISSUER)).toBeNull();
  expect(await currentAccessToken(OTHER_ISSUER)).toBeNull();
});

it('sign-out cannot be undone by a refresh already in flight', async () => {
  await signIn(OTHER_ISSUER);
  expireSoon();

  let finishRefresh!: (value: { accessToken: string; expiresIn: number }) => void;
  mockRefresh.mockImplementation(() => new Promise((resolve) => { finishRefresh = resolve; }));
  const pending = currentAccessToken(OTHER_ISSUER);
  while (!finishRefresh) await Promise.resolve();
  await signOut();
  finishRefresh({ accessToken: 'late-token', expiresIn: 3600 });

  expect(await pending).toBeNull();
  expect(mockSecureEntries.has(SESSION_KEY)).toBe(false);
});

// Companion Hub ADR 004, decision 6, with the CI-Mentra server in the place of a Memory.
describe('asking Portal for ML-DSA-65', () => {
  it('asks on the code exchange and every refresh when the appliance lists ML-DSA-65', async () => {
    statusAnswers(['EdDSA', 'ML-DSA-65']);
    await signIn(OTHER_ISSUER, APPLIANCE);
    expireSoon();
    await currentAccessToken(OTHER_ISSUER, APPLIANCE);
    expireSoon();
    await currentAccessToken(OTHER_ISSUER, APPLIANCE);

    expect(mockFetch).toHaveBeenCalledWith(`${APPLIANCE}/api/companion/status`, expect.anything());
    expect(exchangeParams()).toEqual({ code_verifier: 'verifier', ci_token_alg: 'ML-DSA-65' });
    expect(mockRefresh).toHaveBeenCalledTimes(2);
    expect(refreshParams(0)).toEqual({ ci_token_alg: 'ML-DSA-65' });
    expect(refreshParams(1)).toEqual({ ci_token_alg: 'ML-DSA-65' });
  });

  it('reads the status again on the first refresh after the app starts, and only then', async () => {
    statusAnswers(['EdDSA']);
    await signIn(OTHER_ISSUER, APPLIANCE);
    resetTokenAlgStateForTests(); // the app restarts
    statusAnswers(['EdDSA', 'ML-DSA-65']); // the appliance was updated meanwhile
    mockFetch.mockClear();

    expireSoon();
    await currentAccessToken(OTHER_ISSUER, APPLIANCE);
    expireSoon();
    await currentAccessToken(OTHER_ISSUER, APPLIANCE);

    expect(exchangeParams()).toEqual({ code_verifier: 'verifier' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(refreshParams(0)).toEqual({ ci_token_alg: 'ML-DSA-65' });
    expect(refreshParams(1)).toEqual({ ci_token_alg: 'ML-DSA-65' });
  });

  it.each([
    ['does not report the field', () => statusAnswers(undefined)],
    ['reports something other than a list', () => mockFetch.mockResolvedValue(new Response('{"portalTokenAlgs":"ML-DSA-65"}'))],
    ['answers with an error', () => mockFetch.mockResolvedValue(new Response('{}', { status: 500 }))],
    ['cannot be reached', () => mockFetch.mockRejectedValue(new TypeError('Network request failed'))],
  ])('asks for nothing when the appliance %s', async (_, arrange) => {
    arrange();
    await signIn(OTHER_ISSUER, APPLIANCE);
    expireSoon();
    expect(await currentAccessToken(OTHER_ISSUER, APPLIANCE)).toBe('renewed');

    expect(exchangeParams()).toEqual({ code_verifier: 'verifier' });
    expect(refreshParams()).toBeUndefined();
  });

  it('signs in with Ed25519 when the status does not answer in time', async () => {
    jest.useFakeTimers({ doNotFake: ['Date'] });
    mockFetch.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    }));

    const signedIn = signIn(OTHER_ISSUER, APPLIANCE);
    await jest.advanceTimersByTimeAsync(STATUS_TIMEOUT_MS);
    await signedIn;

    expect(exchangeParams()).toEqual({ code_verifier: 'verifier' });
  });

  it('asks for nothing without an appliance address', async () => {
    statusAnswers(['EdDSA', 'ML-DSA-65']);
    await signIn(OTHER_ISSUER);

    expect(mockFetch).not.toHaveBeenCalled();
    expect(exchangeParams()).toEqual({ code_verifier: 'verifier' });
  });
});

describe('falling back to Ed25519 when the appliance refuses ML-DSA-65', () => {
  const refused = () => new CompanionApiError(401, 'Not signed in.');

  async function signInWithMlDsa() {
    statusAnswers(['EdDSA', 'ML-DSA-65']);
    mockExchange.mockResolvedValue({ accessToken: ML_DSA_TOKEN, refreshToken: 'refresh', expiresIn: 3600 });
    mockRefresh.mockResolvedValue({ accessToken: ED25519_TOKEN, expiresIn: 3600 });
    await signIn(OTHER_ISSUER, APPLIANCE);
  }

  it('refreshes once without ci_token_alg, retries once, and remembers the appliance for 24 hours', async () => {
    await signInWithMlDsa();
    const call = jest.fn(async (token: string) => {
      if (token === ML_DSA_TOKEN) throw refused();
      return 'saved';
    });

    expect(await callWithToken(OTHER_ISSUER, APPLIANCE, ML_DSA_TOKEN, call)).toBe('saved');

    expect(call.mock.calls.map(([token]) => token)).toEqual([ML_DSA_TOKEN, ED25519_TOKEN]);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(refreshParams()).toBeUndefined();
    expect(await currentAccessToken(OTHER_ISSUER, APPLIANCE)).toBe(ED25519_TOKEN);
    const until = (mockSaved.ed25519Only as Record<string, number>)[APPLIANCE];
    expect(until - Date.now()).toBeGreaterThan(ED25519_ONLY_MS - 60_000);
    expect(until - Date.now()).toBeLessThanOrEqual(ED25519_ONLY_MS);
  });

  it('asks for Ed25519 while remembered, also after a restart, and for ML-DSA-65 again after 24 hours', async () => {
    await signInWithMlDsa();
    await callWithToken(OTHER_ISSUER, APPLIANCE, ML_DSA_TOKEN, async (token) => {
      if (token === ML_DSA_TOKEN) throw refused();
    });

    resetTokenAlgStateForTests(); // the app restarts and reads the saved list
    await signIn(OTHER_ISSUER, APPLIANCE);
    expireSoon();
    await currentAccessToken(OTHER_ISSUER, APPLIANCE);
    expect(exchangeParams(1)).toEqual({ code_verifier: 'verifier' });
    expect(refreshParams(1)).toBeUndefined();

    const later = Date.now() + ED25519_ONLY_MS + 1;
    jest.spyOn(Date, 'now').mockReturnValue(later);
    await signIn(OTHER_ISSUER, APPLIANCE);
    expect(exchangeParams(2)).toEqual({ code_verifier: 'verifier', ci_token_alg: 'ML-DSA-65' });
  });

  it('tries the Ed25519 token once, and gives up if that is refused too', async () => {
    await signInWithMlDsa();
    const call = jest.fn(async () => { throw refused(); });

    await expect(callWithToken(OTHER_ISSUER, APPLIANCE, ML_DSA_TOKEN, call)).rejects.toBeInstanceOf(CompanionApiError);

    expect(call).toHaveBeenCalledTimes(2);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('does not fall back for a refused Ed25519 token', async () => {
    const call = jest.fn(async () => { throw refused(); });

    await expect(callWithToken(OTHER_ISSUER, APPLIANCE, ED25519_TOKEN, call)).rejects.toBeInstanceOf(CompanionApiError);

    expect(call).toHaveBeenCalledTimes(1);
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockSaved.ed25519Only).toBeNull();
  });

  it('keeps to ML-DSA-65 when the appliance takes nothing else, whatever the refusal was for', async () => {
    await signInWithMlDsa();
    statusAnswers(['ML-DSA-65']);
    const call = jest.fn(async () => { throw refused(); });

    await expect(callWithToken(OTHER_ISSUER, APPLIANCE, ML_DSA_TOKEN, call)).rejects.toBeInstanceOf(CompanionApiError);
    expect(call).toHaveBeenCalledTimes(1);
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockSaved.ed25519Only).toBeNull();

    // An appliance remembered from before it was updated is asked for ML-DSA-65 all the same.
    mockSaved.ed25519Only = { [APPLIANCE]: Date.now() + ED25519_ONLY_MS };
    resetTokenAlgStateForTests();
    await signIn(OTHER_ISSUER, APPLIANCE);
    expect(exchangeParams(1)).toEqual({ code_verifier: 'verifier', ci_token_alg: 'ML-DSA-65' });
  });

  it('gets an ML-DSA-65 token when the appliance requires it but its status could not be read at sign-in', async () => {
    mockFetch.mockRejectedValue(new TypeError('Network request failed'));
    mockExchange.mockResolvedValue({ accessToken: ED25519_TOKEN, refreshToken: 'refresh', expiresIn: 3600 });
    mockRefresh.mockResolvedValue({ accessToken: ML_DSA_TOKEN, expiresIn: 3600 });
    await signIn(OTHER_ISSUER, APPLIANCE);
    statusAnswers(['ML-DSA-65']);
    const call = jest.fn(async (token: string) => {
      if (token === ED25519_TOKEN) throw refused();
      return 'saved';
    });

    expect(await callWithToken(OTHER_ISSUER, APPLIANCE, ED25519_TOKEN, call)).toBe('saved');
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(refreshParams()).toEqual({ ci_token_alg: 'ML-DSA-65' });
  });

  it('does not fall back for other failures', async () => {
    await signInWithMlDsa();
    const call = jest.fn(async () => { throw new CompanionApiError(0, 'Could not reach the appliance.'); });

    await expect(callWithToken(OTHER_ISSUER, APPLIANCE, ML_DSA_TOKEN, call)).rejects.toThrow('Could not reach');

    expect(call).toHaveBeenCalledTimes(1);
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('without a refresh token, gives up now and asks for Ed25519 on the next sign-in', async () => {
    statusAnswers(['EdDSA', 'ML-DSA-65']);
    mockExchange.mockResolvedValue({ accessToken: ML_DSA_TOKEN, refreshToken: undefined as unknown as string, expiresIn: 3600 });
    await signIn(OTHER_ISSUER, APPLIANCE);
    const call = jest.fn(async () => { throw refused(); });

    await expect(callWithToken(OTHER_ISSUER, APPLIANCE, ML_DSA_TOKEN, call)).rejects.toBeInstanceOf(CompanionApiError);
    expect(call).toHaveBeenCalledTimes(1);
    expect(mockRefresh).not.toHaveBeenCalled();

    await signIn(OTHER_ISSUER, APPLIANCE);
    expect(exchangeParams(1)).toEqual({ code_verifier: 'verifier' });
  });
});
