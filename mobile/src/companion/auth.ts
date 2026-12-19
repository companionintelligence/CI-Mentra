// Sign-in with CI-Portal, Authorization Code with PKCE, the flow the other Companion apps use.
// The app holds the tokens in the device keystore and presents the access token to the appliance.
import * as AuthSession from 'expo-auth-session';
import * as SecureStore from 'expo-secure-store';
import * as WebBrowser from 'expo-web-browser';

import { PORTAL_CLIENT_ID, PORTAL_SCOPES, REDIRECT_PATH, REDIRECT_SCHEME, portalDiscoveryIssuer } from './config';
import { needsRefresh, parseStoredTokens, tokensFromResponse, type StoredTokens } from './tokens';

// Completes a browser session that was opened in a tab (on web). Harmless on device.
WebBrowser.maybeCompleteAuthSession();

const KEY_SESSION = 'companion.portal.session.v2';
const LEGACY_KEYS = ['companion.portal.accessToken', 'companion.portal.refreshToken', 'companion.portal.expiresAt'];

const STORE_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

export class SignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SignInError';
  }
}

export function redirectUri(): string {
  return AuthSession.makeRedirectUri({ scheme: REDIRECT_SCHEME, path: REDIRECT_PATH });
}

const discoveries = new Map<string, Promise<AuthSession.DiscoveryDocument>>();

function portalDiscovery(issuer: string): Promise<AuthSession.DiscoveryDocument> {
  if (!discoveries.has(issuer)) {
    const pending = AuthSession.fetchDiscoveryAsync(portalDiscoveryIssuer(issuer)).catch((error: unknown) => {
      discoveries.delete(issuer);
      throw error;
    });
    discoveries.set(issuer, pending);
  }
  return discoveries.get(issuer)!;
}

interface PortalSession {
  issuer: string;
  id: number;
  tokens: StoredTokens;
}

let nextSessionId = Date.now();
let mutationTail: Promise<void> = Promise.resolve();

/** Keep refresh, sign-in and sign-out writes in order so an old refresh cannot resurrect a session. */
async function mutateSession<T>(action: () => Promise<T>): Promise<T> {
  const previous = mutationTail;
  let release!: () => void;
  mutationTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    return await action();
  } finally {
    release();
  }
}

function parseSession(raw: string | null, issuer: string): PortalSession | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PortalSession>;
    if (value.issuer !== issuer || typeof value.id !== 'number' || !value.tokens) return null;
    const tokens = parseStoredTokens({
      accessToken: value.tokens.accessToken,
      refreshToken: value.tokens.refreshToken ?? null,
      expiresAt: String(value.tokens.expiresAt),
    });
    return tokens ? { issuer, id: value.id, tokens } : null;
  } catch {
    return null;
  }
}

async function loadSession(issuer: string): Promise<PortalSession | null> {
  return parseSession(await SecureStore.getItemAsync(KEY_SESSION, STORE_OPTIONS), issuer);
}

async function saveSession(session: PortalSession): Promise<void> {
  await mutateSession(() => SecureStore.setItemAsync(KEY_SESSION, JSON.stringify(session), STORE_OPTIONS));
}

async function clearIfCurrent(session: PortalSession): Promise<void> {
  await mutateSession(async () => {
    if ((await loadSession(session.issuer))?.id === session.id) {
      await SecureStore.deleteItemAsync(KEY_SESSION, STORE_OPTIONS);
    }
  });
}

/** Forgets tokens. The companion controller separately deactivates the owner's queue. */
export async function signOut(): Promise<void> {
  await mutateSession(async () => {
    await Promise.all(
      [KEY_SESSION, ...LEGACY_KEYS].map((key) => SecureStore.deleteItemAsync(key, STORE_OPTIONS)),
    );
  });
}

/** Opens CI-Portal in the browser, exchanges the code and keeps the tokens. */
export async function signIn(issuer: string): Promise<StoredTokens> {
  const document = await portalDiscovery(issuer);
  const redirect = redirectUri();
  const request = new AuthSession.AuthRequest({
    clientId: PORTAL_CLIENT_ID,
    redirectUri: redirect,
    scopes: PORTAL_SCOPES,
    responseType: AuthSession.ResponseType.Code,
    usePKCE: true,
  });

  const result = await request.promptAsync(document);
  if (result.type === 'cancel' || result.type === 'dismiss') {
    throw new SignInError('Sign-in was cancelled.');
  }
  if (result.type !== 'success') {
    throw new SignInError('Sign-in did not finish. Try again.');
  }
  const code = result.params.code;
  const codeVerifier = request.codeVerifier;
  if (!code || !codeVerifier) {
    throw new SignInError('CI-Portal did not return a sign-in code.');
  }

  // No ci_token_alg here or on refresh, so Portal signs Ed25519. The only checker of this token is the
  // CI-Mentra server (jose 5), which cannot verify ML-DSA-65. Portal switches ci-mentra over itself,
  // by its per-client setting for partner clients, once that server can (Hub ADR 004, rule 3 of decision 3).
  const response = await AuthSession.exchangeCodeAsync(
    { clientId: PORTAL_CLIENT_ID, code, redirectUri: redirect, extraParams: { code_verifier: codeVerifier } },
    document,
  );
  const tokens = tokensFromResponse(response, Date.now());
  await saveSession({ issuer, id: ++nextSessionId, tokens });
  return tokens;
}

/** One renewal at a time, shared by every caller that finds the token close to expiry. */
const renewals = new Map<number, Promise<StoredTokens | null>>();

async function renew(session: PortalSession): Promise<StoredTokens | null> {
  if (!session.tokens.refreshToken) {
    return null;
  }
  if (!renewals.has(session.id)) {
    const refreshToken = session.tokens.refreshToken;
    const pending = (async () => {
      try {
        const document = await portalDiscovery(session.issuer);
        const response = await AuthSession.refreshAsync(
          { clientId: PORTAL_CLIENT_ID, refreshToken, scopes: PORTAL_SCOPES },
          document,
        );
        const tokens = tokensFromResponse(
          { ...response, refreshToken: response.refreshToken || refreshToken },
          Date.now(),
        );
        return await mutateSession(async () => {
          if ((await loadSession(session.issuer))?.id !== session.id) return null;
          await SecureStore.setItemAsync(KEY_SESSION, JSON.stringify({ ...session, tokens }), STORE_OPTIONS);
          return tokens;
        });
      } catch {
        return null;
      } finally {
        renewals.delete(session.id);
      }
    })();
    renewals.set(session.id, pending);
  }
  return renewals.get(session.id)!;
}

/**
 * The access token to present now, renewed first when it is close to expiry.
 * Null when the phone is signed out, or when the session can no longer be renewed.
 */
export async function currentAccessToken(issuer: string): Promise<string | null> {
  const session = await loadSession(issuer);
  if (!session) {
    return null;
  }
  const now = Date.now();
  if (!needsRefresh(session.tokens, now)) {
    return session.tokens.accessToken;
  }
  const renewed = await renew(session);
  if (renewed) {
    return renewed.accessToken;
  }
  if (session.tokens.expiresAt > now && (await loadSession(issuer))?.id === session.id) {
    return session.tokens.accessToken;
  }
  await clearIfCurrent(session);
  return null;
}
