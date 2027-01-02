import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import { CliError, isRecord, type StoredProfile } from './types.js';

const DEFAULT_SCOPES = ['user:org:read', 'offline_access'] as const;
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000;
const EXPIRY_SKEW_MS = 60_000;

export const DEFAULT_OAUTH_CLIENT_ID = 'https://prod.floracene.com/.well-known/oauth-client/myelin-cli.json';

export interface ProtectedResourceMetadata {
  resource: string;
  authorizationServer: string;
  scopes: readonly string[];
}

export interface AuthorizationServerMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  clientIdMetadataDocumentSupported?: boolean;
}

export interface OAuthTokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: string;
}

export interface OAuthLoginOptions {
  origin: string;
  profileName: string;
  clientId?: string;
  callbackPort?: number;
  fetchImpl?: typeof fetch;
  openBrowser?: (url: string) => Promise<void>;
  onAuthorizationUrl?: (url: string) => void;
  timeoutMs?: number;
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower === '127.0.0.1' ||
    lower === '::1' ||
    lower === '[::1]'
  );
}

function assertSecureUrl(
  raw: string,
  label: string,
  code: 'invalid_url' | 'oauth_discovery_failed' | 'oauth_login_failed',
): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch (error) {
    throw new CliError(code, `Invalid ${label} URL "${raw}".`, { cause: error });
  }
  if (parsed.protocol === 'https:') return parsed;
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) return parsed;
  throw new CliError(
    code,
    `${label} must use https:// for remote hosts (http:// is allowed only for localhost/127.0.0.1).`,
  );
}

async function readOAuthErrorCode(response: Response): Promise<string | null> {
  try {
    const body: unknown = await response.json();
    if (isRecord(body) && typeof body.error === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(body.error)) {
      return body.error;
    }
    return null;
  } catch {
    return null;
  }
}

export function normalizeOrigin(input: string): string {
  const trimmed = input.trim();
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = assertSecureUrl(withScheme, 'Myelin origin', 'invalid_url');
  if (parsed.username !== '' || parsed.password !== '') {
    throw new CliError('invalid_url', 'Myelin URL must not contain embedded credentials.');
  }
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new CliError('invalid_url', 'Myelin URL must be a base origin without query parameters or hash.');
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '' && parsed.pathname !== '/__platform/mcp') {
    throw new CliError(
      'invalid_url',
      `Unexpected path "${parsed.pathname}" in Myelin URL. Pass the tenant origin, e.g. ${parsed.origin}.`,
    );
  }
  return parsed.origin;
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export async function discoverProtectedResource(
  origin: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ProtectedResourceMetadata> {
  const url = `${origin}/.well-known/oauth-protected-resource/__platform/mcp`;
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json' },
  });
  if (!response.ok) {
    throw new CliError(
      'oauth_discovery_failed',
      `Could not read OAuth discovery metadata at ${url} (HTTP ${response.status}). Check that the Myelin URL is correct.`,
    );
  }
  const body: unknown = await response.json();
  if (!isRecord(body)) {
    throw new CliError('oauth_discovery_failed', `Invalid OAuth protected resource metadata returned by ${url}.`);
  }
  const rawResource =
    typeof body.resource === 'string' && body.resource !== '' ? body.resource : `${origin}/__platform/mcp`;
  assertSecureUrl(rawResource, 'OAuth resource', 'oauth_discovery_failed');
  const servers = Array.isArray(body.authorization_servers)
    ? body.authorization_servers.filter((item): item is string => typeof item === 'string' && item !== '')
    : [];
  const rawAuthServer = servers[0];
  if (rawAuthServer === undefined) {
    throw new CliError(
      'oauth_discovery_failed',
      `OAuth protected resource metadata at ${url} did not advertise an authorization server.`,
    );
  }
  assertSecureUrl(rawAuthServer, 'OAuth authorization server', 'oauth_discovery_failed');
  const scopes = Array.isArray(body.scopes_supported)
    ? body.scopes_supported.filter((item): item is string => typeof item === 'string' && item !== '')
    : [];
  return {
    resource: rawResource,
    authorizationServer: rawAuthServer.replace(/\/+$/, ''),
    scopes: scopes.length > 0 ? scopes : DEFAULT_SCOPES,
  };
}

export function authorizationServerMetadataUrl(authorizationServer: string): string {
  const parsed = assertSecureUrl(authorizationServer, 'OAuth authorization server', 'oauth_discovery_failed');
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}/.well-known/oauth-authorization-server${pathname === '' ? '' : pathname}`;
}

export async function discoverAuthorizationServer(
  authorizationServer: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AuthorizationServerMetadata> {
  const url = authorizationServerMetadataUrl(authorizationServer);
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json' },
  });
  if (!response.ok) {
    throw new CliError(
      'oauth_discovery_failed',
      `Could not read authorization server metadata at ${url} (HTTP ${response.status}).`,
    );
  }
  const body: unknown = await response.json();
  if (!isRecord(body) || typeof body.authorization_endpoint !== 'string' || typeof body.token_endpoint !== 'string') {
    throw new CliError(
      'oauth_discovery_failed',
      `Authorization server metadata at ${url} is missing required endpoints.`,
    );
  }
  assertSecureUrl(body.authorization_endpoint, 'OAuth authorization endpoint', 'oauth_discovery_failed');
  assertSecureUrl(body.token_endpoint, 'OAuth token endpoint', 'oauth_discovery_failed');
  const registrationEndpoint =
    typeof body.registration_endpoint === 'string' && body.registration_endpoint !== ''
      ? body.registration_endpoint
      : undefined;
  if (registrationEndpoint !== undefined) {
    assertSecureUrl(registrationEndpoint, 'OAuth registration endpoint', 'oauth_discovery_failed');
  }
  const clientIdMetadataDocumentSupported = body.client_id_metadata_document_supported === true;
  return {
    authorizationEndpoint: body.authorization_endpoint,
    tokenEndpoint: body.token_endpoint,
    ...(registrationEndpoint === undefined ? {} : { registrationEndpoint }),
    ...(clientIdMetadataDocumentSupported ? { clientIdMetadataDocumentSupported: true } : {}),
  };
}

async function registerDynamicClient(
  registrationEndpoint: string,
  redirectUri: string,
  scopes: readonly string[],
  fetchImpl: typeof fetch,
): Promise<string> {
  const response = await fetchImpl(registrationEndpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      client_name: 'Myelin CLI',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: scopes.join(' '),
    }),
  });
  if (!response.ok) {
    const oauthCode = await readOAuthErrorCode(response);
    throw new CliError(
      'oauth_registration_failed',
      `Dynamic OAuth client registration failed (HTTP ${response.status}${oauthCode === null ? '' : `, ${oauthCode}`}).`,
    );
  }
  const body: unknown = await response.json();
  if (!isRecord(body) || typeof body.client_id !== 'string' || body.client_id === '') {
    throw new CliError('oauth_registration_failed', 'OAuth registration response did not include a client_id.');
  }
  return body.client_id;
}

function parseTokenResponse(
  body: unknown,
  code: 'oauth_token_exchange_failed' | 'oauth_refresh_failed',
): OAuthTokenSet {
  if (!isRecord(body) || typeof body.access_token !== 'string' || body.access_token === '') {
    throw new CliError(code, 'OAuth token response did not include an access_token.');
  }
  const expiresIn = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? body.expires_in : null;
  return {
    accessToken: body.access_token,
    ...(typeof body.refresh_token === 'string' && body.refresh_token !== ''
      ? { refreshToken: body.refresh_token }
      : {}),
    ...(expiresIn !== null && expiresIn > 0
      ? { expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() }
      : {}),
  };
}

async function exchangeAuthorizationCode(input: {
  tokenEndpoint: string;
  clientId: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  resource: string;
  fetchImpl: typeof fetch;
}): Promise<OAuthTokenSet> {
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: input.clientId,
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
    resource: input.resource,
  });
  const response = await input.fetchImpl(input.tokenEndpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: params.toString(),
  });
  if (!response.ok) {
    const oauthCode = await readOAuthErrorCode(response);
    throw new CliError(
      'oauth_token_exchange_failed',
      `OAuth token exchange failed (HTTP ${response.status}${oauthCode === null ? '' : `, ${oauthCode}`}).`,
    );
  }
  return parseTokenResponse(await response.json(), 'oauth_token_exchange_failed');
}

export async function refreshProfileToken(
  profile: StoredProfile,
  fetchImpl: typeof fetch = fetch,
): Promise<StoredProfile> {
  if (profile.refreshToken === undefined) {
    throw new CliError(
      'oauth_refresh_failed',
      `Session for profile "${profile.name}" expired and has no refresh token. Run "myelin login ${profile.origin}".`,
    );
  }
  assertSecureUrl(profile.tokenEndpoint, 'OAuth token endpoint', 'oauth_discovery_failed');
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: profile.clientId,
    refresh_token: profile.refreshToken,
    resource: profile.resource,
  });
  const response = await fetchImpl(profile.tokenEndpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: params.toString(),
  });
  if (!response.ok) {
    const oauthCode = await readOAuthErrorCode(response);
    throw new CliError(
      'oauth_refresh_failed',
      `Could not refresh session for profile "${profile.name}" (HTTP ${response.status}${oauthCode === null ? '' : `, ${oauthCode}`}). Run "myelin login ${profile.origin}".`,
    );
  }
  const tokens = parseTokenResponse(await response.json(), 'oauth_refresh_failed');
  return {
    ...profile,
    accessToken: tokens.accessToken,
    ...(tokens.refreshToken !== undefined
      ? { refreshToken: tokens.refreshToken }
      : { refreshToken: profile.refreshToken }),
    ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}),
  };
}

export function isTokenExpiringSoon(profile: StoredProfile, nowMs = Date.now()): boolean {
  if (profile.expiresAt === undefined) return false;
  const parsed = Date.parse(profile.expiresAt);
  if (Number.isNaN(parsed)) return false;
  return parsed - EXPIRY_SKEW_MS <= nowMs;
}

export function openUrlInBrowser(url: string): Promise<void> {
  const safeUrl = assertSecureUrl(url, 'browser authorization', 'oauth_login_failed').toString();
  return new Promise((resolve) => {
    const command =
      process.platform === 'darwin'
        ? { file: 'open', args: [safeUrl] }
        : process.platform === 'win32'
          ? { file: 'rundll32', args: ['url.dll,FileProtocolHandler', safeUrl] }
          : { file: 'xdg-open', args: [safeUrl] };
    const child = spawn(command.file, command.args, {
      detached: true,
      stdio: 'ignore',
    });
    child.once('error', () => resolve());
    child.unref();
    resolve();
  });
}

const CALLBACK_HTML = (title: string, detail: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>` +
  `<body style="font-family:system-ui,sans-serif;max-width:480px;margin:64px auto;padding:0 16px;">` +
  `<h1>${title}</h1><p>${detail}</p></body></html>`;

interface LoopbackServer {
  redirectUri: string;
  waitForCode: (expectedState: string, timeoutMs: number) => Promise<string>;
  close: () => Promise<void>;
}

async function startLoopbackCallbackServer(callbackPort = 0): Promise<LoopbackServer> {
  if (!Number.isInteger(callbackPort) || callbackPort < 0 || callbackPort > 65535) {
    throw new CliError(
      'invalid_argument',
      `Invalid callback port "${String(callbackPort)}". Use an integer between 0 and 65535 (e.g. --callback-port 8400).`,
    );
  }
  let resolveCallback: ((result: { code: string } | { error: string }) => void) | null = null;
  let expectedStateValue = '';
  const server = http.createServer((req, res) => {
    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }
    if (reqUrl.pathname !== '/callback') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const error = reqUrl.searchParams.get('error');
    const errorDescription = reqUrl.searchParams.get('error_description');
    const state = reqUrl.searchParams.get('state');
    const code = reqUrl.searchParams.get('code');

    if (expectedStateValue === '' || state !== expectedStateValue) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(CALLBACK_HTML('Invalid callback', 'State did not match this sign-in session.'));
      return;
    }
    if (error !== null) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(CALLBACK_HTML('Sign-in failed', 'You can close this window and check your terminal for details.'));
      resolveCallback?.({ error: errorDescription ?? error });
      return;
    }
    if (code === null || code === '') {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end(CALLBACK_HTML('Invalid callback', 'Authorization code was missing. Try logging in again.'));
      resolveCallback?.({ error: 'OAuth callback missing authorization code.' });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(CALLBACK_HTML('Signed in to Myelin', 'You can close this window and return to your terminal.'));
    resolveCallback?.({ code });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(callbackPort, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    server.close();
    throw new CliError('oauth_login_failed', 'Could not bind local OAuth callback server.');
  }
  const redirectUri = `http://127.0.0.1:${address.port}/callback`;

  return {
    redirectUri,
    waitForCode(expectedState: string, timeoutMs: number): Promise<string> {
      expectedStateValue = expectedState;
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          resolveCallback = null;
          reject(new CliError('oauth_login_failed', 'Timed out waiting for browser sign-in to complete.'));
        }, timeoutMs);
        timer.unref();
        resolveCallback = (result) => {
          clearTimeout(timer);
          resolveCallback = null;
          if ('error' in result) {
            reject(new CliError('oauth_login_failed', `OAuth sign-in failed: ${result.error}`));
          } else {
            resolve(result.code);
          }
        };
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

export async function loginWithOAuth(options: OAuthLoginOptions): Promise<StoredProfile> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const origin = normalizeOrigin(options.origin);
  const protectedResource = await discoverProtectedResource(origin, fetchImpl);
  const authServer = await discoverAuthorizationServer(protectedResource.authorizationServer, fetchImpl);
  const explicitClientId = options.clientId?.trim() ? options.clientId.trim() : undefined;
  const cimdClientId =
    explicitClientId === undefined && authServer.clientIdMetadataDocumentSupported === true
      ? DEFAULT_OAUTH_CLIENT_ID
      : undefined;
  const resolvedStaticClientId = explicitClientId ?? cimdClientId;
  const registrationEndpoint = authServer.registrationEndpoint;
  if (resolvedStaticClientId === undefined && registrationEndpoint === undefined) {
    throw new CliError(
      'oauth_discovery_failed',
      `Authorization server ${protectedResource.authorizationServer} does not advertise Client ID Metadata Document support or a dynamic client registration endpoint. Pass --client-id <client-id-or-metadata-url> or set MYELIN_OAUTH_CLIENT_ID.`,
    );
  }

  const loopback = await startLoopbackCallbackServer(options.callbackPort ?? 0);
  try {
    const clientId =
      resolvedStaticClientId !== undefined
        ? resolvedStaticClientId
        : registrationEndpoint !== undefined
          ? await registerDynamicClient(registrationEndpoint, loopback.redirectUri, protectedResource.scopes, fetchImpl)
          : (() => {
              throw new CliError(
                'oauth_discovery_failed',
                `Authorization server ${protectedResource.authorizationServer} does not advertise Client ID Metadata Document support or a dynamic client registration endpoint.`,
              );
            })();
    const { verifier, challenge } = createPkcePair();
    const state = randomBytes(24).toString('base64url');
    const authUrl = new URL(authServer.authorizationEndpoint);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', loopback.redirectUri);
    authUrl.searchParams.set('scope', protectedResource.scopes.join(' '));
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('resource', protectedResource.resource);

    const codePromise = loopback.waitForCode(state, options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS);
    options.onAuthorizationUrl?.(authUrl.toString());
    if (options.openBrowser !== undefined) {
      await options.openBrowser(authUrl.toString());
    }
    const code = await codePromise;
    const tokens = await exchangeAuthorizationCode({
      tokenEndpoint: authServer.tokenEndpoint,
      clientId,
      code,
      redirectUri: loopback.redirectUri,
      codeVerifier: verifier,
      resource: protectedResource.resource,
      fetchImpl,
    });

    return {
      name: options.profileName,
      origin,
      resource: protectedResource.resource,
      authorizationServer: protectedResource.authorizationServer,
      tokenEndpoint: authServer.tokenEndpoint,
      clientId,
      scopes: protectedResource.scopes,
      accessToken: tokens.accessToken,
      ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}),
      ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}),
      loggedInAt: new Date().toISOString(),
    };
  } finally {
    await loopback.close();
  }
}
