import { MonidError } from '../utils/error.js';

/**
 * OAuth 2.0 Device Authorization Grant (RFC 8628). The machine running the
 * CLI never opens the sign-up page: a person opens a link in their OWN
 * browser, signs up or in there, and approves a short code. An agent on a
 * server with no usable browser can then get a key without facing the
 * sign-up's human check (MON-436).
 */

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
/** `user:org:read` lets the person pick the workspace on the approval page. */
const SCOPE = 'openid profile email user:org:read';
const DEFAULT_INTERVAL_SEC = 5;

export interface AuthServer {
  deviceEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
}

/** A login waiting for approval. `deviceCode` is a secret: never print it. */
export interface PendingLogin {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  clientId: string;
  intervalSec: number;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface LoginDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export const defaultLoginDeps: LoginDeps = {
  fetch: (url, init) => fetch(url, init),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: () => Date.now(),
};

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await res.json();
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined;

function form(fields: Record<string, string>): RequestInit {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(fields).toString(),
    signal: AbortSignal.timeout(15_000),
  };
}

/** The API publishes its login server, so dev and sandbox CLIs find their own. */
export async function discoverAuthServer(
  apiBaseUrl: string,
  deps: LoginDeps = defaultLoginDeps,
): Promise<AuthServer> {
  const url = `${apiBaseUrl.replace(/\/+$/, '')}/.well-known/oauth-authorization-server`;
  const res = await deps.fetch(url, { signal: AbortSignal.timeout(15_000) });
  const body = await readJson(res);
  const deviceEndpoint = str(body.device_authorization_endpoint);
  const tokenEndpoint = str(body.token_endpoint);
  if (!res.ok || !deviceEndpoint || !tokenEndpoint) {
    throw new MonidError('LOGIN_UNAVAILABLE', 'This Monid server does not offer CLI login.');
  }
  return { deviceEndpoint, tokenEndpoint, revocationEndpoint: str(body.revocation_endpoint) };
}

export async function startDeviceLogin(
  server: AuthServer,
  clientId: string,
  deps: LoginDeps = defaultLoginDeps,
): Promise<PendingLogin> {
  const res = await deps.fetch(server.deviceEndpoint, form({ client_id: clientId, scope: SCOPE }));
  const body = await readJson(res);
  const deviceCode = str(body.device_code);
  const userCode = str(body.user_code);
  const verificationUrl = str(body.verification_uri_complete) ?? str(body.verification_uri);
  if (!res.ok || !deviceCode || !userCode || !verificationUrl) {
    throw new MonidError(
      'LOGIN_UNAVAILABLE',
      `Could not start the login: ${str(body.error_description) ?? str(body.error) ?? `HTTP ${res.status}`}`,
    );
  }
  const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 600;
  return {
    deviceCode,
    userCode,
    verificationUrl,
    tokenEndpoint: server.tokenEndpoint,
    revocationEndpoint: server.revocationEndpoint,
    clientId,
    intervalSec: typeof body.interval === 'number' ? body.interval : DEFAULT_INTERVAL_SEC,
    expiresAt: deps.now() + expiresIn * 1000,
  };
}

/** Wait until the person approves. Returns the short-lived access token. */
export async function waitForApproval(
  login: PendingLogin,
  deps: LoginDeps = defaultLoginDeps,
): Promise<string> {
  let intervalSec = login.intervalSec;
  while (deps.now() < login.expiresAt) {
    await deps.sleep(intervalSec * 1000);
    let res: Response;
    try {
      res = await deps.fetch(
        login.tokenEndpoint,
        form({ grant_type: DEVICE_GRANT, device_code: login.deviceCode, client_id: login.clientId }),
      );
    } catch {
      // A dropped poll is not an answer. RFC 8628 §3.5: back off, keep going.
      intervalSec += DEFAULT_INTERVAL_SEC;
      continue;
    }
    const body = await readJson(res);
    const token = str(body.access_token);
    if (res.ok && token) return token;
    const error = str(body.error);
    if (error === 'authorization_pending') continue;
    if (error === 'slow_down' || res.status >= 500 || res.status === 429) {
      intervalSec += DEFAULT_INTERVAL_SEC;
      continue;
    }
    if (error === 'access_denied') {
      throw new MonidError('LOGIN_DENIED', 'The login was declined in the browser.');
    }
    if (error === 'expired_token') break;
    throw new MonidError(
      'LOGIN_FAILED',
      `The login failed: ${str(body.error_description) ?? error ?? `HTTP ${res.status}`}`,
    );
  }
  throw new MonidError('LOGIN_EXPIRED', 'The code expired before it was approved. Run `monid login` again.');
}

/** The token has done its job once a key exists. Best effort. */
export async function revokeToken(
  login: PendingLogin,
  token: string,
  deps: LoginDeps = defaultLoginDeps,
): Promise<void> {
  if (!login.revocationEndpoint) return;
  try {
    await deps.fetch(login.revocationEndpoint, form({ token, client_id: login.clientId }));
  } catch {
    // It expires on its own.
  }
}
