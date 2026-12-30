import { API_BASE_URL, VERSION } from '../config/constants.js';
import { MonidError, type RateLimitDetails } from '../utils/error.js';
import { canApplyProxyInProcess, hasProxyEnv } from '../utils/network.js';
import { waitSecondsUntil } from '../utils/poll.js';
import type {
  BalanceResponse,
  UsageResponse,
  DiscoverResponse,
  TagsResponse,
  DisputeRequest,
  DisputeResponse,
  ExternalResourceDetail,
  FeedbackResponse,
  InspectResponse,
  PromoCodesListResponse,
  RedeemPromoCodeResponse,
  Resource,
  ResourceEventsResponse,
  ResourceListResponse,
  ResourceReleaseResponse,
  RunResponse,
  RunDetailResponse,
  RunStopResponse,
  SetupTelemetryRequest,
  RunsListResponse,
  ApiErrorResponse,
  TopupConfigResponse,
  TopupSessionResponse,
  WhoamiResponse,
  WorkspaceListResponse,
} from './types.js';

export class MonidPublicAPI {
  private baseUrl: string;

  constructor(config?: { baseUrl?: string }) {
    this.baseUrl = (config?.baseUrl ?? API_BASE_URL).replace(/\/+$/, '');
  }

  async sendSetupTelemetry(input: SetupTelemetryRequest): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);

    try {
      const res = await fetch(`${this.baseUrl}/public/v1/telemetry/skill-setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}

/**
 * A server-side wait on a run request (RFC 7240 `Prefer: wait=N`), up to the
 * deadline `until` (epoch ms). Every attempt asks for the seconds left then,
 * so retries never wait longer in total. `onAnswer` gets the
 * `Preference-Applied: wait=<n>` the server sent (undefined when absent: an
 * older server that ignores `Prefer`) and how long the request took.
 */
export interface ServerWait {
  until: number;
  onAnswer?: (info: { preferenceApplied?: number; tookMs: number }) => void;
}

/** `ServerWait`, or `Prefer: respond-async` (answer at once). */
export type RunWait = ServerWait | { respondAsync: true };

/**
 * The most one request asks the server to wait. The server clamps the wait
 * to the workspace's cap (90 s by default, configurable, so the CLI does not
 * assume it); this bound only keeps one request, plus the margin below,
 * under the 300 s that Node's HTTP client allows for response headers.
 */
export const MAX_REQUEST_WAIT_SEC = 240;
/** A waited request is given this much longer than its wait before it is aborted. */
export const WAIT_REQUEST_MARGIN_SEC = 30;

/** Seconds from `Preference-Applied: wait=<n>`, or undefined. */
export function preferenceAppliedWait(v: string | null): number | undefined {
  const m = v ? /(?:^|[\s,;])wait\s*=\s*"?(\d+)/i.exec(v) : null;
  return m ? Number(m[1]) : undefined;
}

/** Total attempts (first try included) for a safely repeatable request. */
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 250;

export class MonidAPI {
  private baseUrl: string;
  private apiKey: string;
  private maxAttempts: number;
  private retryDelayMs: number;

  constructor(config: {
    baseUrl?: string;
    apiKey: string;
    maxAttempts?: number;
    retryDelayMs?: number;
  }) {
    this.baseUrl = (config.baseUrl ?? API_BASE_URL).replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.maxAttempts = Math.max(1, config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.retryDelayMs = config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  }

  /**
   * `fetch` rejects with a bare `TypeError: fetch failed` when the request
   * never completed (DNS, reset, TLS, timeout). Surfacing that verbatim gave
   * users `UNKNOWN: fetch failed` with no cause and no hint what to do next.
   *
   * Requests that are safe to repeat (`retryable`) are retried a few times
   * with backoff: reads, and a POST /v1/run that carries an
   * `Idempotency-Key` (a repeat with the same key returns the SAME run, never
   * a new run and a second charge). A paid run WITHOUT a key is never
   * repeated automatically, because the server may have received the request
   * before the connection dropped.
   *
   * A retryable request is also repeated when the answer is a transient
   * gateway/edge failure (502/503/504 that is not a run body) or, for a keyed
   * run, `409 IDEMPOTENCY_KEY_IN_USE` (the first request is still starting).
   * The 504 matters most: the edge gives a synchronous run 120 s, and before
   * keys a slow or busy run surfaced only as `HTTP 504` with no run id.
   *
   * The body is read HERE, inside the same try: a connection that drops after
   * the headers arrived makes `res.text()` reject with the same bare
   * `TypeError: terminated`, and that failure needs the same recovery (retry
   * a read, name the cause and warn about the paid run otherwise).
   */
  private async fetchWithRecovery(
    method: string,
    path: string,
    url: string,
    init: RequestInit | (() => RequestInit),
    retryable: boolean,
    opts?: { acceptRunBody?: boolean; idempotencyKey?: string },
  ): Promise<{ res: Response; raw: string }> {
    const attempts = retryable ? this.maxAttempts : 1;
    for (let attempt = 1; ; attempt++) {
      const backoff = this.retryDelayMs * 2 ** (attempt - 1);
      let res: Response | undefined;
      let raw = '';
      try {
        // A function builds each attempt afresh: a waited request asks for
        // the time left NOW, so a retry never multiplies the wait.
        res = await fetch(url, typeof init === 'function' ? init() : init);
        if (res.status !== 204) raw = await res.text();
      } catch (cause) {
        // An error answer whose body dropped still has its status and
        // headers: they decide below, as for any error answer. Retrying it
        // blindly would repeat a 400 or skip a long Retry-After.
        if (!res || res.ok) {
          if (attempt < attempts) {
            await sleep(backoff);
            continue;
          }
          throw networkError(method, path, cause, attempt, retryable, opts?.idempotencyKey);
        }
      }
      if (attempt < attempts) {
        const retryIn = transientRetryDelay(res, raw, backoff, opts);
        if (retryIn !== undefined) {
          await sleep(retryIn);
          continue;
        }
      }
      return { res, raw };
    }
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    opts?: {
      idempotent?: boolean;
      acceptRunBody?: boolean;
      /** Human label for a rate-limit message (`discover`, `tinyfish /search`). */
      label?: string;
      /** Sent as `Idempotency-Key`; makes the request safe to repeat. */
      idempotencyKey?: string;
      /** How long the server may hold this run request (`Prefer`). */
      wait?: RunWait;
    },
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const baseHeaders: Record<string, string> = {
      // No key → an anonymous call (the `/public/v1/*` routes).
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      'Content-Type': 'application/json',
      'X-Monid-Client': `cli@${VERSION}`,
      ...(opts?.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}),
    };

    const payload = body ? JSON.stringify(body) : undefined;
    const init = (): RequestInit => {
      const wait = opts?.wait;
      if (!wait) return { method, headers: baseHeaders, body: payload };
      if ('respondAsync' in wait) {
        return { method, headers: { ...baseHeaders, Prefer: 'respond-async' }, body: payload };
      }
      const waitSec = Math.min(waitSecondsUntil(wait.until), MAX_REQUEST_WAIT_SEC);
      return {
        method,
        headers: { ...baseHeaders, Prefer: `wait=${waitSec}` },
        body: payload,
        // Our own limit on one attempt: well past the wait asked for, so the
        // server's answer at the end of its wait always arrives.
        signal: AbortSignal.timeout((waitSec + WAIT_REQUEST_MARGIN_SEC) * 1000),
      };
    };

    const sentAt = Date.now();
    const { res, raw } = await this.fetchWithRecovery(
      method,
      path,
      url,
      opts?.wait ? init : init(),
      method === 'GET' || opts?.idempotent === true || !!opts?.idempotencyKey,
      { acceptRunBody: opts?.acceptRunBody, idempotencyKey: opts?.idempotencyKey },
    );

    if (opts?.wait && 'onAnswer' in opts.wait && opts.wait.onAnswer) {
      opts.wait.onAnswer({
        preferenceApplied: preferenceAppliedWait(res.headers.get('preference-applied')),
        tookMs: Date.now() - sentAt,
      });
    }

    if (res.status === 204) {
      return undefined as T;
    }

    // Not every response on this socket comes from the API. A gateway, proxy
    // or load balancer in front of it answers 5xx with an HTML error page,
    // and an unparsed body must not cost us the status: parsing FIRST turned
    // a plain 502 into `Unexpected token '<', "<html>..." is not valid JSON`
    // and threw the status away, so an upstream blip read as a broken CLI.
    // Parse defensively and let the status drive the error instead.
    let data: (T & ApiErrorResponse) | undefined;
    let parsed = false;
    try {
      data = JSON.parse(raw) as T & ApiErrorResponse;
      parsed = true;
    } catch {
      // Body is not JSON — handled below, by status first.
    }

    if (!res.ok) {
      // A sync run the provider answered keeps the provider's HTTP status
      // (TIMED_OUT: 408), but the body is the finished run — a result to
      // render, not an error.
      if (opts?.acceptRunBody && isRunBody(data)) {
        return withRunRateLimit(data as object, res.headers) as T;
      }
      const message =
        data?.error?.message ?? data?.message ?? `HTTP ${res.status}`;
      // The API's envelope is { code: <http>, message, errorCode, hints? }:
      // the machine code is top-level `errorCode` (always present on current
      // APIs). Prefer it, then a nested error.code, then the same code the
      // API would have sent for that status.
      const code = data?.errorCode ?? data?.error?.code ?? statusToCode(res.status);
      throw new MonidError(code, message, res.status, {
        retryAfterSec: retryAfterSeconds(res.headers.get('retry-after')),
        limitedOn: opts?.label ?? defaultLabel(method, path),
        rateLimit: rateLimitDetails(res.status, res.headers),
        hints: isHintMap(data?.hints) ? data.hints : undefined,
        idempotencyKey: opts?.idempotencyKey,
      });
    }

    // 2xx that is not JSON is still a broken response — name it, and show
    // enough of the body to tell a captive portal from a bad deploy.
    if (!parsed) {
      throw new MonidError(
        'INVALID_RESPONSE',
        `Expected JSON from ${url} but got ${describeBody(res, raw)}`,
        res.status,
        // A keyed run that got a broken 2xx may well exist: keep the key.
        { idempotencyKey: opts?.idempotencyKey },
      );
    }

    if (opts?.acceptRunBody && isRunBody(data)) {
      return withRunRateLimit(data as object, res.headers) as T;
    }
    return data as T;
  }

  async discover(
    query: string,
    limit?: number,
    minScore?: number,
    includeUnavailable?: boolean,
    filter?: { tags?: string[]; excludeTags?: string[] },
  ): Promise<DiscoverResponse> {
    const body: Record<string, unknown> = { query };
    if (limit !== undefined) body.limit = limit;
    if (minScore !== undefined) body.minScore = minScore;
    // Sent only when opting IN, so the request body is byte-identical to
    // before for every existing caller (the server defaults it to false).
    if (includeUnavailable) body.includeUnavailable = true;
    // Tag filter (`monid tags` lists the values): keep endpoints with ANY of
    // `tags`, drop those with ANY of `excludeTags`. Unknown tag → 400 that
    // names the allowed ones. Sent only when given.
    if (filter?.tags?.length) body.tags = filter.tags;
    if (filter?.excludeTags?.length) body.excludeTags = filter.excludeTags;
    return this.request('POST', '/v1/discover', body, { idempotent: true, label: 'discover' });
  }

  async inspect(
    provider: string,
    endpoint: string,
  ): Promise<InspectResponse> {
    return this.request('POST', '/v1/inspect', { provider, endpoint }, { idempotent: true, label: 'inspect' });
  }

  async run(
    provider: string,
    endpoint: string,
    body?: Record<string, unknown>,
    queryParams?: Record<string, unknown>,
    pathParams?: Record<string, unknown>,
    opts?: { idempotencyKey?: string; wait?: RunWait },
  ): Promise<RunResponse> {
    let input: Record<string, unknown> = {};
    if (body && Object.keys(body).length > 0) input.body = body;
    if (queryParams && Object.keys(queryParams).length > 0) input.queryParams = queryParams;
    if (pathParams && Object.keys(pathParams).length > 0) input.pathParams = pathParams;

    const reqBody: Record<string, unknown> = { provider, endpoint };
    if (Object.keys(input).length > 0) reqBody.input = input;

    return this.request('POST', '/v1/run', reqBody, {
      acceptRunBody: true,
      label: `${provider} ${endpoint}`,
      idempotencyKey: opts?.idempotencyKey,
      wait: opts?.wait,
    });
  }

  /**
   * `GET /v1/runs/{runId}`. With `wait`, the server holds the request until
   * the run finishes or the wait is over (`Prefer: wait=N`); without it, it
   * answers at once.
   */
  async getRun(runId: string, opts?: { wait?: ServerWait }): Promise<RunDetailResponse> {
    return this.request('GET', `/v1/runs/${encodeURIComponent(runId)}`, undefined, {
      wait: opts?.wait,
    });
  }

  async stopRun(runId: string): Promise<RunStopResponse> {
    return this.request('POST', `/v1/runs/${encodeURIComponent(runId)}/stop`);
  }

  /** `GET /public/v1/tags`: the public endpoint tags and what they mean. */
  async tags(): Promise<TagsResponse> {
    return this.request('GET', '/public/v1/tags', undefined, { label: 'tags' });
  }

  /** `GET /v1/usage`: workspace spend summary for a range. */
  async getUsage(opts?: { range?: string; top?: string }): Promise<UsageResponse> {
    const params = new URLSearchParams();
    if (opts?.range !== undefined) params.set('range', opts.range);
    if (opts?.top !== undefined) params.set('top', opts.top);
    const qs = params.toString();
    return this.request('GET', `/v1/usage${qs ? `?${qs}` : ''}`);
  }

  async getBalance(): Promise<BalanceResponse> {
    return this.request('GET', '/v1/wallet/balance');
  }

  /** Top-up limits and fees (`wallet:read`). */
  async getTopupConfig(): Promise<TopupConfigResponse> {
    return this.request('GET', '/v1/wallet/topup');
  }

  /** Create a one-time checkout session; open its `url` to pay. */
  async createTopupSession(amount: number): Promise<TopupSessionResponse> {
    return this.request('POST', '/v1/wallet/topup/sessions', {
      amount,
      currency: 'USD',
    });
  }

  async listRuns(
    limit?: number,
    cursor?: string,
  ): Promise<RunsListResponse> {
    const params = new URLSearchParams();
    if (limit !== undefined) params.set('limit', String(limit));
    if (cursor) params.set('cursor', cursor);
    const qs = params.toString();
    return this.request('GET', `/v1/runs${qs ? `?${qs}` : ''}`);
  }

  // --- Promo codes ---

  async listPromoCodes(
    limit?: number,
    cursor?: string,
  ): Promise<PromoCodesListResponse> {
    const params = new URLSearchParams();
    if (limit !== undefined) params.set('limit', String(limit));
    if (cursor) params.set('cursor', cursor);
    const qs = params.toString();
    return this.request('GET', `/v1/wallet/promo-codes${qs ? `?${qs}` : ''}`);
  }

  async redeemPromoCode(code: string): Promise<RedeemPromoCodeResponse> {
    return this.request('POST', '/v1/wallet/promo-codes/redeem', { code });
  }

  // --- Feedback ---

  async sendFeedback(text: string, runId?: string): Promise<FeedbackResponse> {
    const body: Record<string, unknown> = { text };
    if (runId) body.runId = runId;
    return this.request('POST', '/v1/feedback', body);
  }

  // --- Dispute ---

  async sendDispute(input: DisputeRequest): Promise<DisputeResponse> {
    return this.request('POST', '/v1/dispute', input);
  }

  // --- Auth ---

  async whoami(): Promise<WhoamiResponse> {
    return this.request('GET', '/v1/auth/whoami');
  }

  async listWorkspaces(): Promise<WorkspaceListResponse> {
    return this.request('GET', '/v1/auth/workspaces');
  }

  // --- Resources ---

  async listResources(opts?: {
    provider?: string;
    resourceType?: string;
    state?: string;
    limit?: number;
    cursor?: string;
  }): Promise<ResourceListResponse> {
    const params = new URLSearchParams();
    if (opts?.provider) params.set('provider', opts.provider);
    if (opts?.resourceType) params.set('resourceType', opts.resourceType);
    if (opts?.state) params.set('state', opts.state);
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts?.cursor) params.set('cursor', opts.cursor);
    const qs = params.toString();
    return this.request('GET', `/v1/resources${qs ? `?${qs}` : ''}`);
  }

  async getResource(resourceId: string): Promise<Resource> {
    return this.request('GET', `/v1/resources/${encodeURIComponent(resourceId)}`);
  }

  async getResourceExternal(
    resourceId: string,
    kind: string,
  ): Promise<ExternalResourceDetail> {
    return this.request(
      'GET',
      `/v1/resources/${encodeURIComponent(resourceId)}/external/${encodeURIComponent(kind)}`,
    );
  }

  async listResourceEvents(
    resourceId: string,
    opts?: { limit?: number; cursor?: string },
  ): Promise<ResourceEventsResponse> {
    const params = new URLSearchParams();
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    if (opts?.cursor) params.set('cursor', opts.cursor);
    const qs = params.toString();
    return this.request(
      'GET',
      `/v1/resources/${encodeURIComponent(resourceId)}/events${qs ? `?${qs}` : ''}`,
    );
  }

  async releaseResource(resourceId: string): Promise<ResourceReleaseResponse> {
    return this.request(
      'POST',
      `/v1/resources/${encodeURIComponent(resourceId)}/release`,
    );
  }
}

/** Name the failure and say what is safe to do next. */
function networkError(
  method: string,
  path: string,
  cause: unknown,
  attempts: number,
  retried: boolean,
  idempotencyKey?: string,
): MonidError {
  const detail = describeCause(cause);
  const tried = attempts > 1 ? ` after ${attempts} attempts` : '';
  let hint: string;
  if (method === 'POST' && path === '/v1/run' && idempotencyKey) {
    hint =
      'No response was received, so the run may or may not have been created. ' +
      `Repeat the same command with --idempotency-key '${idempotencyKey}' to get that run ` +
      'without a second charge.';
  } else if (retried) {
    hint = 'This looks like a transient network problem; try again shortly.';
  } else if (method === 'POST' && path === '/v1/run') {
    hint =
      'No response was received, so the run may or may not have been created ' +
      "(runs are paid and are not retried automatically). Check 'monid runs list' " +
      'before running again.';
  } else {
    hint =
      'No response was received, so the request may or may not have been applied. ' +
      'Check its effect before repeating it.';
  }
  const env = networkEnvHint(cause);
  const err = new MonidError(
    'NETWORK_ERROR',
    `Network request failed${tried} (${method} ${path}): ${detail}. ${hint}${env ? ` ${env}` : ''}`,
    undefined,
    idempotencyKey ? { idempotencyKey } : undefined,
  );
  (err as Error & { cause?: unknown }).cause = cause;
  return err;
}

/**
 * Node-specific fixes for failures where curl works. Returns '' when the
 * cause is not one of them.
 */
export function networkEnvHint(
  cause: unknown,
  env: NodeJS.ProcessEnv = process.env,
  proxyInProcess: boolean = canApplyProxyInProcess(),
): string {
  const codes: string[] = [];
  const msgs: string[] = [];
  // Walk `cause` AND an AggregateError's `errors`: Node's happy eyeballs
  // reports one failure per address, and the first one's code (e.g.
  // ENETUNREACH on IPv6) can hide a later ETIMEDOUT. Bounded, no cycles.
  const queue: unknown[] = [cause];
  const seen = new Set<unknown>();
  while (queue.length > 0 && seen.size < 16) {
    const e = queue.shift();
    if (!(e instanceof Error) || seen.has(e)) continue;
    seen.add(e);
    const code = (e as Error & { code?: string }).code;
    if (code) codes.push(code);
    msgs.push(e.message);
    queue.push((e as Error & { cause?: unknown }).cause);
    if (e instanceof AggregateError) queue.push(...e.errors);
  }
  const text = msgs.join(' ');
  const has = (...c: string[]) => c.some((x) => codes.includes(x));

  if (
    has('UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT') ||
    /local issuer certificate/i.test(text)
  ) {
    return (
      "Node does not use the system certificate store: if a proxy or firewall re-signs HTTPS, " +
      'point NODE_EXTRA_CA_CERTS at its CA bundle (e.g. /etc/ssl/cert.pem) or set NODE_USE_SYSTEM_CA=1.'
    );
  }
  if (has('ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED')) {
    if (hasProxyEnv(env) && env.NODE_USE_ENV_PROXY !== '1' && !proxyInProcess) {
      return (
        'A proxy variable (HTTPS_PROXY/HTTP_PROXY) is set but this Node ignores it for fetch; ' +
        'upgrade to Node 24.14+ (or 25.4+), which the CLI then configures itself, or start it with NODE_USE_ENV_PROXY=1 (Node 22.21+ or 24.0+).'
      );
    }
    return (
      'If curl reaches the API from this host, check for a proxy (set HTTPS_PROXY, plus NODE_USE_ENV_PROXY=1 on Node 22.21+/24.0+) ' +
      'or a broken IPv6 route (try NODE_OPTIONS=--dns-result-order=ipv4first).'
    );
  }
  return '';
}

/** `fetch failed` hides the real reason in `cause` (e.g. ECONNRESET). */
function describeCause(cause: unknown): string {
  if (!(cause instanceof Error)) return String(cause);
  const inner = (cause as Error & { cause?: unknown }).cause;
  if (inner instanceof Error) {
    const code = (inner as Error & { code?: string }).code;
    const text = inner.message || inner.name;
    return `${cause.message}: ${code && !text.includes(code) ? `${code} ` : ''}${text}`;
  }
  return cause.message || cause.name;
}

/**
 * `Retry-After` as whole seconds. The API sends a delay in seconds; HTTP also
 * allows an HTTP-date, which is converted to the remaining seconds (never
 * negative). Anything else yields undefined.
 */
export function retryAfterSeconds(v: string | null, now: number = Date.now()): number | undefined {
  if (v === null || v.trim() === '') return undefined;
  const n = Number(v);
  if (Number.isFinite(n)) return n >= 0 ? Math.ceil(n) : undefined;
  const at = Date.parse(v);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - now) / 1000));
}

/**
 * A 429's `RateLimit-Limit`, `-Remaining` and `-Reset` headers as numbers
 * (the `X-RateLimit-` spelling when the standard one is absent). Values that
 * are missing or not a non-negative number are left out; undefined for any
 * other status, or when none is usable. `Retry-After` is handled by
 * `retryAfterSeconds`.
 */
export function rateLimitDetails(status: number, headers: Headers): RateLimitDetails | undefined {
  if (status !== 429) return undefined;
  return rateLimitFromHeaders(headers);
}

/**
 * The `RateLimit-Limit`, `-Remaining` and `-Reset` headers of ANY response as
 * numbers (the `X-RateLimit-` spelling when the standard one is absent):
 * the binding limit's quota left and the seconds until more. Undefined when
 * none is usable.
 */
export function rateLimitFromHeaders(headers: Headers): RateLimitDetails | undefined {
  const out: RateLimitDetails = {};
  for (const key of ['limit', 'remaining', 'reset'] as const) {
    const raw = headers.get(`ratelimit-${key}`) ?? headers.get(`x-ratelimit-${key}`);
    const n = raw === null || raw.trim() === '' ? NaN : Number(raw);
    if (Number.isFinite(n) && n >= 0) out[key] = n;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * A `POST /v1/run` answer with the quota it left attached as `rateLimit`
 * (from its `RateLimit-*` headers), so a caller can pace a batch BEFORE it
 * hits a 429 — e.g. a free tier's shared hourly cap. A body that already
 * has a `rateLimit` field, or a response without the headers, is returned
 * as is.
 */
function withRunRateLimit<T extends object>(data: T, headers: Headers): T {
  const rateLimit = rateLimitFromHeaders(headers);
  if (!rateLimit || 'rateLimit' in data) return data;
  return { ...data, rateLimit };
}

/** `GET /v1/runs/abc?x=1` → `GET /v1/runs/abc` */
function defaultLabel(method: string, path: string): string {
  return `${method} ${path.split('?')[0]}`;
}

/**
 * Describe a body that failed to parse as JSON, for an error message.
 * Reports the declared content type and a short, whitespace-collapsed
 * snippet — enough to identify an HTML error page or a captive portal
 * without dumping a whole document into the terminal.
 */
function describeBody(res: Response, raw: string): string {
  const type = res.headers.get('content-type')?.split(';')[0]?.trim();
  const snippet = raw.trim().replace(/\s+/g, ' ').slice(0, 80);
  if (!snippet) {
    return type ? `an empty ${type} body` : 'an empty body';
  }
  return `${type ?? 'an unknown content type'}: ${snippet}${raw.trim().length > 80 ? '…' : ''}`;
}

/** A run (`runId` + `status`), as opposed to a `{ code, message }` error. */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Statuses a gateway or the edge answers for a blip, not the API's verdict. */
const TRANSIENT_STATUSES = new Set([502, 503, 504]);

/** Longest `Retry-After` the CLI waits out by itself before giving up. */
const MAX_AUTO_RETRY_AFTER_SEC = 10;

/**
 * How long to wait before repeating a retryable request that got `res`, or
 * undefined when the answer is final. Transient: a 502/503/504 that is not a
 * run body (a sync run keeps the provider's status, so a provider 502/503/504
 * is a RESULT) and, for a keyed run, 409 `IDEMPOTENCY_KEY_IN_USE`. A
 * `Retry-After` longer than a few seconds is the server asking for a real
 * pause: surfaced, not slept through.
 */
function transientRetryDelay(
  res: Response,
  raw: string,
  backoffMs: number,
  opts?: { acceptRunBody?: boolean; idempotencyKey?: string },
): number | undefined {
  const keyInUse = res.status === 409 && !!opts?.idempotencyKey;
  if (!TRANSIENT_STATUSES.has(res.status) && !keyInUse) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    data = undefined;
  }
  if (keyInUse && (data as ApiErrorResponse | undefined)?.errorCode !== 'IDEMPOTENCY_KEY_IN_USE') {
    return undefined;
  }
  if (opts?.acceptRunBody && isRunBody(data)) return undefined;
  const retryAfter = retryAfterSeconds(res.headers.get('retry-after'));
  if (retryAfter === undefined) return backoffMs;
  if (retryAfter > MAX_AUTO_RETRY_AFTER_SEC) return undefined;
  return Math.max(backoffMs, retryAfter * 1000);
}

function isRunBody(data: unknown): boolean {
  return typeof data === 'object' && data !== null && 'runId' in data && 'status' in data;
}

/**
 * The API's status-default `errorCode`s. Used when an error body has none —
 * an older API, or a non-JSON page from a gateway in front of it — so one
 * kind of failure reports one code whichever answered.
 */
const STATUS_DEFAULT_CODE: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  402: 'WALLET_NOT_ACTIVE',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  409: 'CONFLICT',
  410: 'GONE',
  413: 'PAYLOAD_TOO_LARGE',
  429: 'RATE_LIMITED',
  500: 'INTERNAL_ERROR',
  501: 'NOT_IMPLEMENTED',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
};

function statusToCode(status: number): string {
  return STATUS_DEFAULT_CODE[status] ?? `HTTP_${status}`;
}

/** An error body's `hints`: a map of phrase → rendered next step. */
function isHintMap(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
