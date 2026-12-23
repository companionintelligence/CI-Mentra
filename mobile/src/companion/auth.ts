// Sign-in with CI-Portal, Authorization Code with PKCE, the flow the other Companion apps use.
// The app holds the tokens in the device keystore and presents the access token to the appliance.
import * as AuthSession from 'expo-auth-session';
import * as SecureStore from 'expo-secure-store';
import * as WebBrowser from 'expo-web-browser';

import { CompanionApiError } from './api';
import { PORTAL_CLIENT_ID, PORTAL_SCOPES, REDIRECT_PATH, REDIRECT_SCHEME, portalDiscoveryIssuer } from './config';
import { loadEd25519Only, saveEd25519Only } from './persistence';
import {
  applianceMlDsaSupport,
  ED25519_ONLY_MS,
  ML_DSA_ALG,
  parseEd25519Only,
  tokenAlg,
  tokenAlgParams,
  type Ed25519OnlyUntil,
  type MlDsaSupport,
} from './tokenAlg';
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

// Asking for ML-DSA-65 (Companion Hub ADR 004, decision 6). The app reads the appliance's status before
// each sign-in and before the first refresh after it starts, and asks Portal for ML-DSA-65 on the code
// exchange and every refresh while the appliance lists it. An appliance that refuses an ML-DSA-65 token
// anyway is remembered as Ed25519-only for 24 hours, unless it takes nothing else: then the refusal has
// another reason, such as an account that is not the owner's (tokenAfterRefusal).

let ed25519Only: Promise<Ed25519OnlyUntil> | null = null;
/** What each appliance's status said, read at most once per sign-in and once per app start. */
const statusReads = new Map<string, Promise<MlDsaSupport>>();

function rememberedEd25519Only(): Promise<Ed25519OnlyUntil> {
  ed25519Only ??= loadEd25519Only().then(parseEd25519Only, () => ({}));
  return ed25519Only;
}

async function asksForMlDsa(applianceUrl: string | undefined, readAgain: boolean): Promise<boolean> {
  if (!applianceUrl) return false;
  if (readAgain || !statusReads.has(applianceUrl)) {
    statusReads.set(applianceUrl, applianceMlDsaSupport(applianceUrl));
  }
  const support = await statusReads.get(applianceUrl)!;
  if (support !== 'accepted') return support === 'required';
  const until = (await rememberedEd25519Only())[applianceUrl];
  return until === undefined || until <= Date.now();
}

async function rememberEd25519Only(applianceUrl: string): Promise<void> {
  const now = Date.now();
  const kept = Object.entries(await rememberedEd25519Only()).filter(([, until]) => until > now);
  const next: Ed25519OnlyUntil = { ...Object.fromEntries(kept), [applianceUrl]: now + ED25519_ONLY_MS };
  ed25519Only = Promise.resolve(next);
  // Kept in memory for this run even when the phone cannot save it.
  await saveEd25519Only(next).catch(() => undefined);
}

/** Forgets what this run has read and remembered. For tests: an app start begins with neither. */
export function resetTokenAlgStateForTests(): void {
  ed25519Only = null;
  statusReads.clear();
}

/** Opens CI-Portal in the browser, exchanges the code and keeps the tokens. */
export async function signIn(issuer: string, applianceUrl?: string): Promise<StoredTokens> {
  // Read now, while the person is in the browser. A failed or slow read means Ed25519.
  const askMlDsa = asksForMlDsa(applianceUrl, true);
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

  const response = await AuthSession.exchangeCodeAsync(
    {
      clientId: PORTAL_CLIENT_ID,
      code,
      redirectUri: redirect,
      extraParams: { code_verifier: codeVerifier, ...tokenAlgParams(await askMlDsa) },
    },
    document,
  );
  const tokens = tokensFromResponse(response, Date.now());
  await saveSession({ issuer, id: ++nextSessionId, tokens });
  return tokens;
}

/** One renewal at a time, shared by every caller that finds the token close to expiry. */
const renewals = new Map<number, Promise<StoredTokens | null>>();

async function renew(session: PortalSession, applianceUrl: string | undefined): Promise<StoredTokens | null> {
  if (!session.tokens.refreshToken) {
    return null;
  }
  if (!renewals.has(session.id)) {
    const refreshToken = session.tokens.refreshToken;
    const pending = (async () => {
      try {
        const [document, askMlDsa] = await Promise.all([
          portalDiscovery(session.issuer),
          asksForMlDsa(applianceUrl, false),
        ]);
        const response = await AuthSession.refreshAsync(
          {
            clientId: PORTAL_CLIENT_ID,
            refreshToken,
            scopes: PORTAL_SCOPES,
            ...(askMlDsa ? { extraParams: tokenAlgParams(true) } : {}),
          },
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
export async function currentAccessToken(issuer: string, applianceUrl?: string): Promise<string | null> {
  const session = await loadSession(issuer);
  if (!session) {
    return null;
  }
  const now = Date.now();
  if (!needsRefresh(session.tokens, now)) {
    return session.tokens.accessToken;
  }
  const renewed = await renew(session, applianceUrl);
  if (renewed) {
    return renewed.accessToken;
  }
  if (session.tokens.expiresAt > now && (await loadSession(issuer))?.id === session.id) {
    return session.tokens.accessToken;
  }
  await clearIfCurrent(session);
  return null;
}

/**
 * The appliance refused this token: get one with the other signature, when that may be why. Reads the
 * appliance's status again first, since the last read may have failed or the appliance been updated.
 *
 * - An ML-DSA-65 token, and the appliance also takes Ed25519: remember it as Ed25519-only for 24 hours.
 * - An Ed25519 token, and the appliance takes ML-DSA-65: ask for ML-DSA-65.
 *
 * Returns the token to retry with, or null when the signature is not the reason or there is nothing to
 * renew with (then the next sign-in asks for the right one).
 */
export async function tokenAfterRefusal(
  issuer: string,
  applianceUrl: string,
  refusedToken: string,
): Promise<string | null> {
  const refusedMlDsa = tokenAlg(refusedToken) === ML_DSA_ALG;
  statusReads.set(applianceUrl, applianceMlDsaSupport(applianceUrl));
  const support = await statusReads.get(applianceUrl)!;
  if (refusedMlDsa) {
    if (support === 'required') return null;
    await rememberEd25519Only(applianceUrl);
  } else if (!(await asksForMlDsa(applianceUrl, false))) {
    return null;
  }
  const isOther = (token: string) => (tokenAlg(token) === ML_DSA_ALG) !== refusedMlDsa;
  const before = await loadSession(issuer);
  if (!before) {
    return null;
  }
  // A renewal already under way may still ask for the refused signature; let it finish, then look again.
  await renewals.get(before.id);
  const session = await loadSession(issuer);
  if (!session) {
    return null;
  }
  // Another request may have got the other kind already; otherwise renew once.
  const tokens = isOther(session.tokens.accessToken) ? session.tokens : await renew(session, applianceUrl);
  return tokens && isOther(tokens.accessToken) ? tokens.accessToken : null;
}

/**
 * Runs `call` with `token`. When the appliance refuses it with 401 and may take the other signature, it
 * gets such a token (tokenAfterRefusal) and retries once. Any other failure, or a second refusal, is thrown.
 */
export async function callWithToken<T>(
  issuer: string,
  applianceUrl: string,
  token: string,
  call: (token: string) => Promise<T>,
): Promise<T> {
  try {
    return await call(token);
  } catch (error) {
    if (!(error instanceof CompanionApiError) || error.status !== 401) {
      throw error;
    }
    const retry = await tokenAfterRefusal(issuer, applianceUrl, token);
    if (!retry) {
      throw error;
    }
    return call(retry);
  }
}
