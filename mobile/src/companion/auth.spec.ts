const mockSecureEntries = new Map<string, string>();
const mockFetchDiscovery = jest.fn(async (url: string) => ({ authorizationEndpoint: `${url}/authorize` }));
const mockRefresh = jest.fn(async () => ({ accessToken: 'renewed', expiresIn: 3600 }));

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
  exchangeCodeAsync: async () => ({ accessToken: 'new-token', refreshToken: 'refresh', expiresIn: 3600 }),
  refreshAsync: () => mockRefresh(),
}));

import { currentAccessToken, signIn, signOut } from './auth';

const SESSION_KEY = 'companion.portal.session.v2';
const DEFAULT_ISSUER = 'https://hub.companionintelligence.com';
const OTHER_ISSUER = 'https://hub.example.test';

beforeEach(async () => {
  await signOut();
  mockSecureEntries.clear();
  mockFetchDiscovery.mockClear();
  mockRefresh.mockReset();
  mockRefresh.mockResolvedValue({ accessToken: 'renewed', expiresIn: 3600 });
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
  const session = JSON.parse(mockSecureEntries.get(SESSION_KEY)!);
  session.tokens.expiresAt = Date.now() + 100;
  mockSecureEntries.set(SESSION_KEY, JSON.stringify(session));

  let finishRefresh!: (value: { accessToken: string; expiresIn: number }) => void;
  mockRefresh.mockImplementation(() => new Promise((resolve) => { finishRefresh = resolve; }));
  const pending = currentAccessToken(OTHER_ISSUER);
  while (!finishRefresh) await Promise.resolve();
  await signOut();
  finishRefresh({ accessToken: 'late-token', expiresIn: 3600 });

  expect(await pending).toBeNull();
  expect(mockSecureEntries.has(SESSION_KEY)).toBe(false);
});
