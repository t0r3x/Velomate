import { GarminConnect } from '@flow-js/garmin-connect';
import axios from 'axios';
import { GarminSSOClient } from './sso.service';
import { getSetting, setSetting } from './database.service';
import logger from '../logger';

const OAUTH1_KEY = 'garmin_oauth1_token';
const OAUTH2_KEY = 'garmin_oauth2_token';

let gcClient: GarminConnect | null = null;

// ── Auth result cache ──────────────────────────────────────────────────────────
// Prevents a live Garmin API call on every /api/status poll (every 30 s).
// Valid sessions are cached for 5 min; failed checks for 2 min.
interface AuthCache { valid: boolean; expiresAt: number; }
let authCache: AuthCache | null = null;
const AUTH_TTL_SUCCESS = 5 * 60 * 1000;   // 5 minutes
const AUTH_TTL_FAILURE = 2 * 60 * 1000;   // 2 minutes

/**
 * Bumped by logout and login. A session check that started before either must not write its
 * result (or a refreshed token) afterwards: that put a logged-out athlete back in.
 */
let authEpoch = 0;

/** Call on logout: clears in-memory cache and removes stored tokens from DB. */
export const invalidateAuthCache = (): void => {
  authEpoch++;
  authCache = null;
  authInFlight = null;
  setSetting(OAUTH1_KEY, '');
  setSetting(OAUTH2_KEY, '');
  gcClient = null; // force a fresh client instance on next use
};

/**
 * Replaces the library's response interceptor. On a 401 it tried to refresh the token itself
 * with our placeholder OAuth1 token, which always fails: it then left a module-global
 * `isRefreshing` flag set, so every later 401 waited forever (also after a new login), and a
 * 401 without a token resolved to `undefined` instead of failing (a feedback PUT "succeeded").
 * Velomate refreshes its own token (checkSession), so here an error is just an error, with the
 * library's own "ERROR: (status), ..." message that callers match on (e.g. a 404).
 */
const replaceResponseInterceptor = (client: GarminConnect): void => {
  const http = client.client as any;
  const interceptors = http.client.interceptors.response;
  if (typeof interceptors.clear === 'function') interceptors.clear();
  else interceptors.handlers = [];
  interceptors.use(
    (response: any) => response,
    (error: any) => {
      const response = axios.isAxiosError(error) ? error.response : undefined;
      if (response?.status === 401) authCache = null; // look again (and refresh) on the next check
      if (response) http.handleError(response); // throws the library's error
      throw error;
    }
  );
};

export const getGarminClient = (): GarminConnect => {
  if (!gcClient) {
    const username = process.env.GARMIN_USERNAME || 'placeholder@example.com';
    const password = process.env.GARMIN_PASSWORD || 'placeholder';
    gcClient = new GarminConnect({ username, password });
    replaceResponseInterceptor(gcClient);
  }
  return gcClient;
};

const hasStoredTokens = (): boolean => {
  const o1 = getSetting(OAUTH1_KEY);
  const o2 = getSetting(OAUTH2_KEY);
  return !!(o1 && o1.length > 2 && o2 && o2.length > 2);
};

export const hasCachedSession = (): boolean => hasStoredTokens();

const withTimeout = <T>(promise: Promise<T>, ms: number, label: string): Promise<T> =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    )
  ]);

// Client IDs to try when exchanging/refreshing tokens (most recent first)
const DI_CLIENT_IDS = [
  'GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2',
  'GARMIN_CONNECT_MOBILE_ANDROID_DI_2024Q4',
  'GARMIN_CONNECT_MOBILE_ANDROID_DI',
];

const DI_HEADERS = {
  'Content-Type': 'application/x-www-form-urlencoded',
  'User-Agent': 'GCM-Android-5.23',
  'X-Garmin-User-Agent': 'com.garmin.android.apps.connectmobile/5.23; ; Google/sdk_gphone64_arm64/google; Android/33; Dalvik/2.1.0',
};

/**
 * Attempts to obtain a new access token using the stored refresh token, with the client ID
 * that issued it (OAuth wants the issuing client; a token from the iOS ID could never be
 * refreshed when only the Android IDs were tried). Tokens stored before the ID was kept try
 * the Android IDs as before. Returns the raw token response plus the ID that worked, or null.
 */
const refreshAccessToken = async (refreshToken: string, issuedTo?: string): Promise<{ data: any; clientId: string } | null> => {
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }).toString();

  for (const clientId of issuedTo ? [issuedTo] : DI_CLIENT_IDS) {
    try {
      const credentials = Buffer.from(`${clientId}:`).toString('base64');
      const response = await withTimeout(
        axios.post('https://diauth.garmin.com/di-oauth2-service/oauth/token', body, {
          headers: { ...DI_HEADERS, Authorization: `Basic ${credentials}` }
        }),
        8000,
        'Garmin token refresh'
      );
      logger.info(`[Garmin] Access token refreshed (client: ${clientId})`);
      return { data: response.data, clientId };
    } catch (err: any) {
      logger.warn(`[Garmin] Refresh failed for ${clientId}: ${err.message}`);
    }
  }
  return null;
};

/**
 * One check at a time. On launch the status poll and the startup auto-check arrive together;
 * with a cold cache and an expiring token both sent the same refresh token, and when Garmin
 * rotates it the loser failed, wrote its stale token over the fresh one, and reported the
 * athlete logged out for the cache's two minutes.
 */
let authInFlight: Promise<boolean> | null = null;

export const trySessionAuth = (): Promise<boolean> => {
  // Return cached result while still fresh — avoids live Garmin call every 30 s
  if (authCache && Date.now() < authCache.expiresAt) {
    return Promise.resolve(authCache.valid);
  }
  if (!authInFlight) {
    const check: Promise<boolean> = checkSession().finally(() => { if (authInFlight === check) authInFlight = null; });
    authInFlight = check;
  }
  return authInFlight;
};

const checkSession = async (): Promise<boolean> => {
  const epoch = authEpoch;
  const current = (): boolean => epoch === authEpoch;
  const client = getGarminClient();
  try {
    if (hasStoredTokens()) {
      const oauth1Token = JSON.parse(getSetting(OAUTH1_KEY)!);
      let oauth2Token   = JSON.parse(getSetting(OAUTH2_KEY)!);

      // Refresh proactively when access token is expired or expires within 5 minutes
      const expiresAt      = (oauth2Token.expires_at ?? 0) * 1000;  // convert to ms
      const refreshToken   = oauth2Token.refresh_token as string | undefined;
      const almostExpired  = Date.now() >= expiresAt - 5 * 60 * 1000;

      if (almostExpired && refreshToken) {
        logger.info('[Garmin] Access token expired/expiring — refreshing…');
        const result = await refreshAccessToken(refreshToken, oauth2Token.client_id);
        const refreshed = result?.data;
        if (!current()) return false; // logged out or in again meanwhile
        if (refreshed?.access_token) {
          const now = Math.floor(Date.now() / 1000);
          const expiresIn = refreshed.expires_in || 3600;
          oauth2Token = {
            ...oauth2Token,
            access_token:    refreshed.access_token,
            refresh_token:   refreshed.refresh_token || refreshToken,
            expires_in:      expiresIn,
            expires_at:      now + expiresIn,
            expires_date:    new Date((now + expiresIn) * 1000).toISOString(),
            last_update_date: new Date().toISOString(),
            client_id:       result!.clientId,
          };
          setSetting(OAUTH2_KEY, JSON.stringify(oauth2Token));
          logger.info('[Garmin] New access token saved to DB.');
        } else {
          logger.warn('[Garmin] Token refresh failed — will try existing token.');
        }
      }

      (client.client as any).oauth1Token = oauth1Token;
      (client.client as any).oauth2Token = oauth2Token;
      await withTimeout(client.getUserSettings(), 8000, 'Garmin getUserSettings');
      if (!current()) return false;
      logger.info('Successfully authenticated using DB-stored tokens.');
      authCache = { valid: true, expiresAt: Date.now() + AUTH_TTL_SUCCESS };
      return true;
    }
  } catch (error: any) {
    logger.warn(`Stored session is invalid or expired: ${error.message}`);
  }
  if (!current()) return false;
  authCache = { valid: false, expiresAt: Date.now() + AUTH_TTL_FAILURE };
  return false;
};

export const loginGarmin = async (username?: string, password?: string): Promise<void> => {
  const client = getGarminClient();
  const user = username || process.env.GARMIN_USERNAME;
  const pass = password || process.env.GARMIN_PASSWORD;

  if (!user || !pass) throw new Error('Username and password are required.');

  logger.info(`Attempting login for user: ${user}`);
  await client.login(user, pass);
  logger.info('Login successful.');
};

/**
 * Exchange a Garmin CAS serviceTicketId for a DI Bearer token.
 * This mirrors the ha-garmin Python library's token exchange approach,
 * which is compatible with tickets from both the portal and mobile JSON APIs.
 */
async function exchangeTicketForDIToken(ticket: string, serviceUrl: string): Promise<any> {
  const extraHeaders = {
    'X-Garmin-Paired-App-Version': '10861',
    'X-Garmin-Client-Platform': 'Android',
    'X-App-Ver': '10861',
    'X-Lang': 'en',
    'Accept-Language': 'en-US,en;q=0.9'
  };

  const clientIdsWithIos = [...DI_CLIENT_IDS, 'GARMIN_CONNECT_MOBILE_IOS_DI'];

  for (const clientId of clientIdsWithIos) {
    try {
      const credentials = Buffer.from(`${clientId}:`).toString('base64');
      const body = new URLSearchParams({
        client_id: clientId,
        service_ticket: ticket,
        grant_type: 'https://connectapi.garmin.com/di-oauth2-service/oauth/grant/service_ticket',
        service_url: serviceUrl
      }).toString();

      const response = await withTimeout(
        axios.post('https://diauth.garmin.com/di-oauth2-service/oauth/token', body, {
          headers: { ...DI_HEADERS, ...extraHeaders, Authorization: `Basic ${credentials}` }
        }),
        8000,
        'Garmin ticket exchange'
      );

      logger.info(`[Garmin] DI Bearer token obtained with client ID: ${clientId}`);
      return { ...response.data, client_id: clientId };
    } catch (err: any) {
      const status = err.response?.status || 'no-response';
      logger.warn(`[Garmin] DI exchange failed for ${clientId} (${status}): ${err.message}`);
    }
  }

  throw new Error('All DI client IDs failed. Cannot exchange ticket for Bearer token.');
}

export const finalizeLogin = async (ticket: string, ssoClient?: GarminSSOClient): Promise<void> => {
  const client = getGarminClient();
  const serviceUrl = ssoClient?.getUsedServiceUrl() || 'https://connect.garmin.com/app';

  logger.info(`[Garmin] Exchanging ticket for DI Bearer token (service: ${serviceUrl})...`);
  const diToken = await exchangeTicketForDIToken(ticket, serviceUrl);

  // Build an oauth2Token object compatible with the @flow-js/garmin-connect library.
  // The library only needs access_token for Authorization headers.
  const now = Math.floor(Date.now() / 1000);
  const expiresIn = diToken.expires_in || 3600;
  const refreshExpiresIn = diToken.refresh_token_expires_in || 7776000;

  const oauth2Token = {
    scope: diToken.scope || '',
    jti: diToken.jti || '',
    access_token: diToken.access_token,
    token_type: 'Bearer',
    refresh_token: diToken.refresh_token || '',
    expires_in: expiresIn,
    refresh_token_expires_in: refreshExpiresIn,
    expires_at: now + expiresIn,
    refresh_token_expires_at: now + refreshExpiresIn,
    last_update_date: new Date().toISOString(),
    expires_date: new Date((now + expiresIn) * 1000).toISOString(),
    client_id: diToken.client_id,   // refresh with the client that issued it
  };

  // Inject the Bearer token directly into the library's internal client
  (client.client as any).oauth2Token = oauth2Token;

  const oauth1Token = {
    oauth_token: 'di_bearer_placeholder',
    oauth_token_secret: ''
  };
  (client.client as any).oauth1Token = oauth1Token;

  // Persist tokens to the database
  setSetting(OAUTH1_KEY, JSON.stringify(oauth1Token));
  setSetting(OAUTH2_KEY, JSON.stringify(oauth2Token));
  logger.info('[Garmin] Tokens saved to database.');

  // Mark session as valid so the next /api/status poll returns immediately. A check that
  // started before this login must not overwrite it.
  authEpoch++;
  authCache = { valid: true, expiresAt: Date.now() + AUTH_TTL_SUCCESS };

  logger.info('[Garmin] Login finalized. Bearer token is active.');
};
