import { describe, it, expect, afterEach } from 'bun:test';
import { MonidAPI, retryAfterSeconds, preferenceAppliedWait, MAX_REQUEST_WAIT_SEC } from '../../src/api/client.js';
import { MonidError } from '../../src/utils/error.js';
import { VERSION } from '../../src/config/constants.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Answer the next request with this exact body, status and content type. */
function stubFetch(body: string, status: number, contentType: string): void {
  globalThis.fetch = (async () =>
    new Response(body, {
      status,
      headers: { 'content-type': contentType },
    })) as typeof fetch;
}

const api = new MonidAPI({ apiKey: 'test-key', baseUrl: 'https://api.example.test' });

/** The bare `<html>` + CRLF error page a gateway returns — not the API. */
const GATEWAY_HTML = '<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>...</body>\r\n</html>';

describe('MonidAPI request error handling', () => {
  it('reports the HTTP status when a gateway answers 5xx with HTML', async () => {
    // Regression: the body was parsed BEFORE the status was checked, so this
    // surfaced as `Unexpected token '<', "<html>..." is not valid JSON` and
    // the 502 was lost entirely.
    stubFetch(GATEWAY_HTML, 502, 'text/html');

    const err = await api.whoami().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(MonidError);
    expect((err as MonidError).statusCode).toBe(502);
    // The API's status default for 502 — same code with or without a body.
    expect((err as MonidError).code).toBe('BAD_GATEWAY');
    expect((err as MonidError).message).toBe('HTTP 502');
    expect((err as MonidError).message).not.toContain('Unexpected token');
  });

  it('maps a non-JSON 401 to the API status default', async () => {
    stubFetch(GATEWAY_HTML, 401, 'text/html');

    const err = await api.whoami().then(() => null, (e: unknown) => e);
    expect((err as MonidError).code).toBe('UNAUTHENTICATED');
    expect((err as MonidError).statusCode).toBe(401);
  });

  it('reports UNAUTHENTICATED for a 401 from an older API (no errorCode) and a current one', async () => {
    stubFetch(JSON.stringify({ code: 401, message: 'Invalid API key' }), 401, 'application/json');
    const older = await api.whoami().then(() => null, (e: unknown) => e);
    stubFetch(
      JSON.stringify({ code: 401, message: 'Invalid API key', errorCode: 'UNAUTHENTICATED' }),
      401,
      'application/json',
    );
    const current = await api.whoami().then(() => null, (e: unknown) => e);
    expect((older as MonidError).code).toBe('UNAUTHENTICATED');
    expect((current as MonidError).code).toBe('UNAUTHENTICATED');
  });

  it('passes a specific API errorCode and its hints through', async () => {
    stubFetch(
      JSON.stringify({
        code: 400,
        message: 'Invalid input for /search: body.q: expected string',
        errorCode: 'VALIDATION_FAILED',
        hints: { "see the endpoint's input schema": 'monid inspect -p tinyfish -e /search' },
      }),
      400,
      'application/json',
    );
    const err = (await api.whoami().then(() => null, (e: unknown) => e)) as MonidError;
    expect(err.code).toBe('VALIDATION_FAILED');
    expect(err.hints).toEqual({
      "see the endpoint's input schema": 'monid inspect -p tinyfish -e /search',
    });
  });

  it('keeps HTTP_<status> for a status the API has no default for', async () => {
    stubFetch(GATEWAY_HTML, 504, 'text/html');
    const err = (await api.whoami().then(() => null, (e: unknown) => e)) as MonidError;
    expect(err.code).toBe('HTTP_504');
  });

  it('still prefers a structured API error message over the status', async () => {
    stubFetch(
      JSON.stringify({ error: { code: 'INSUFFICIENT_BALANCE', message: 'Balance too low' } }),
      402,
      'application/json',
    );

    const err = await api.whoami().then(() => null, (e: unknown) => e);
    expect((err as MonidError).code).toBe('INSUFFICIENT_BALANCE');
    expect((err as MonidError).message).toBe('Balance too low');
  });

  it('names a 2xx that is not JSON instead of throwing a parse error', async () => {
    stubFetch('<html>\r\n<body>captive portal</body>\r\n</html>', 200, 'text/html');

    const err = await api.whoami().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(MonidError);
    expect((err as MonidError).code).toBe('INVALID_RESPONSE');
    expect((err as MonidError).message).toContain('Expected JSON');
    expect((err as MonidError).message).toContain('text/html');
    expect((err as MonidError).message).not.toContain('Unexpected token');
  });

  it('describes an empty 2xx body rather than reporting a parse error', async () => {
    stubFetch('', 200, 'application/json');

    const err = await api.whoami().then(() => null, (e: unknown) => e);
    expect((err as MonidError).code).toBe('INVALID_RESPONSE');
    expect((err as MonidError).message).toContain('empty');
  });

  it('truncates a long non-JSON body in the error message', async () => {
    stubFetch('x'.repeat(5000), 200, 'text/plain');

    const err = await api.whoami().then(() => null, (e: unknown) => e);
    expect((err as MonidError).message).toContain('…');
    expect((err as MonidError).message.length).toBeLessThan(200);
  });

  it('returns the parsed payload on a normal 200', async () => {
    stubFetch(JSON.stringify({ workspace: 'Test Workspace' }), 200, 'application/json');

    const out = await api.whoami() as unknown as { workspace: string };
    expect(out.workspace).toBe('Test Workspace');
  });
});

describe('MonidAPI request headers', () => {
  it('identifies itself as cli@<version>', async () => {
    let sent: Headers | undefined;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      sent = new Headers(init?.headers);
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    await api.whoami();
    expect(sent?.get('X-Monid-Client')).toBe(`cli@${VERSION}`);
  });
});

describe('MonidAPI sendFeedback', () => {
  function captureRequest(response: unknown, status = 201) {
    const sent: { url?: string; method?: string; body?: unknown } = {};
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      sent.url = url;
      sent.method = init?.method;
      sent.body = init?.body ? JSON.parse(String(init.body)) : undefined;
      return new Response(JSON.stringify(response), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    return sent;
  }

  it('POSTs the text to /v1/feedback and returns the stored id', async () => {
    const sent = captureRequest({ feedbackId: 'fb-1', createdAt: '2026-10-20T00:00:00.000Z' });

    const out = await api.sendFeedback('great results');
    expect(sent.method).toBe('POST');
    expect(sent.url).toBe('https://api.example.test/v1/feedback');
    expect(sent.body).toEqual({ text: 'great results' });
    expect(out.feedbackId).toBe('fb-1');
  });

  it('includes runId only when given', async () => {
    const sent = captureRequest({ feedbackId: 'fb-2', createdAt: '2026-10-20T00:00:00.000Z' });

    await api.sendFeedback('stale posts', '01JGXYZABCDEFGHJKMNPQRSTVW');
    expect(sent.body).toEqual({ text: 'stale posts', runId: '01JGXYZABCDEFGHJKMNPQRSTVW' });
  });

  it('surfaces a 404 for an unknown run as NOT_FOUND', async () => {
    captureRequest({ code: 404, message: 'Run 01X not found' }, 404);

    const err = await api.sendFeedback('x', '01X').then(() => null, (e: unknown) => e);
    expect((err as MonidError).statusCode).toBe(404);
    expect((err as MonidError).code).toBe('NOT_FOUND');
    expect((err as MonidError).message).toBe('Run 01X not found');
  });
});

describe('MonidAPI sendDispute', () => {
  it('POSTs the body to /v1/dispute and returns the stored id', async () => {
    let sent: { url?: string; method?: string; body?: unknown } = {};
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      sent = { url, method: init?.method, body: JSON.parse(String(init?.body)) };
      return new Response(
        JSON.stringify({ disputeId: 'dp-1', createdAt: '2026-10-20T00:00:00.000Z' }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const body = {
      runIds: ['run-a'],
      reason: 'stale',
      context: { userQuery: 'latest posts', runIds: ['run-a'] },
    };
    const out = await api.sendDispute(body);
    expect(sent.method).toBe('POST');
    expect(sent.url).toBe('https://api.example.test/v1/dispute');
    expect(sent.body).toEqual(body);
    expect(out.disputeId).toBe('dp-1');
  });
});

describe('MonidAPI network failures', () => {
  const fast = { apiKey: 'test-key', baseUrl: 'https://api.example.test', retryDelayMs: 0 };

  /** Reject like undici: TypeError('fetch failed') with the reason in cause. */
  function failedFetch(): TypeError {
    const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    return new TypeError('fetch failed', { cause });
  }

  it('retries a read after a transient fetch failure and succeeds', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls < 3) throw failedFetch();
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const res = await new MonidAPI(fast).whoami();
    expect(res).toEqual({ ok: true } as never);
    expect(calls).toBe(3);
  });

  it('throws a descriptive NETWORK_ERROR once read retries are exhausted', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw failedFetch();
    }) as typeof fetch;

    const err = await new MonidAPI(fast).getRun('run_1').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(MonidError);
    expect((err as MonidError).code).toBe('NETWORK_ERROR');
    expect((err as MonidError).message).toContain('ECONNRESET');
    expect((err as MonidError).message).toContain('GET /v1/runs/run_1');
    expect(calls).toBe(3);
  });

  it('never retries the paid run request and points to runs list', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      throw failedFetch();
    }) as typeof fetch;

    const err = await new MonidAPI(fast).run('anyapi', '/tiktok.search_keyword', { q: 'x' })
      .then(() => null, (e: unknown) => e);
    expect(calls).toBe(1);
    expect((err as MonidError).code).toBe('NETWORK_ERROR');
    expect((err as MonidError).message).toContain('monid runs list');
  });

  /** Headers arrived, then the socket dropped while the body was streaming. */
  function bodyDropResponse(): Response {
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => {
        throw new TypeError('terminated', {
          cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
        });
      },
    } as unknown as Response;
  }

  it('retries a read whose body stream drops after the headers', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) return bodyDropResponse();
      return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    const res = await new MonidAPI(fast).whoami();
    expect(res).toEqual({ ok: true } as never);
    expect(calls).toBe(2);
  });

  it('does not retry a run whose body stream drops, and still names the cause', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return bodyDropResponse();
    }) as typeof fetch;

    const err = await new MonidAPI(fast).run('anyapi', '/x', { q: 'x' })
      .then(() => null, (e: unknown) => e);
    expect(calls).toBe(1);
    expect((err as MonidError).code).toBe('NETWORK_ERROR');
    expect((err as MonidError).message).toContain('UND_ERR_SOCKET');
    expect((err as MonidError).message).toContain('monid runs list');
  });

  it('retries read-only discover', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) throw failedFetch();
      return new Response('{"results":[]}', { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    await new MonidAPI(fast).discover('web search results');
    expect(calls).toBe(2);
  });
});

describe('MonidAPI run: provider non-2xx', () => {
  // Bodies rendered by the API's own `buildCompletedRunBody` (services
  // `routes/_shared/run-response.ts`) for a sync COMPLETED run: the response
  // status mirrors the provider's (402 → 502), the body is the whole run.
  // 403: prod run 01M4Z0C45J63GV8C76P6YJRFTK. 502: Clay all-items-failed,
  // vendor body from the stored output of run 01M5C69MG6RAK9DTHH9X1NAF43.
  const RUN_403 = {
    runId: '01M4Z0C45J63GV8C76P6YJRFTK',
    provider: 'contactout',
    endpoint: '/v1/email/verify',
    status: 'COMPLETED',
    output: null,
    providerResponse: {
      httpStatus: 403,
      error: {
        message: "You're out of credits, please email your sales manager or book a meeting: https://contactout.com/meeting?utm_source=api-out-of-credits",
        status_code: 403,
      },
    },
    price: {
      type: 'PER_RESULT',
      amount: { value: 0.01, currency: 'USD' },
      notes: ['Charged only on a definitive verdict — disposable and unknown results are free.'],
    },
    billing: { reportedCost: { currency: 'USD', value: 0, unit: 'MICRO_DOLLAR' } },
    resultCount: 0,
    billedUnits: 0,
    createdAt: '2026-10-15T05:25:47.649Z',
    completedAt: '2026-10-15T05:25:48.178Z',
    hints: {
      'inspect the endpoint': 'monid inspect -p contactout -e /v1/email/verify',
      'find other endpoints': "monid discover -q '<QUERY>'",
      'run again': "monid run -p contactout -e /v1/email/verify -i '<BODY>' --query '<QUERY_PARAMS>' --path '<PATH_PARAMS>'",
    },
  };
  const RUN_502 = {
    runId: '01M5C69MG6RAK9DTHH9X1NAF43',
    provider: 'clay',
    endpoint: '/enrichment/mobile-phone',
    status: 'COMPLETED',
    output: null,
    providerResponse: {
      httpStatus: 502,
      error: {
        routine_run_id: 'run_0tn75sdAB7ZDqrkBC2E',
        status: 'complete',
        total: 1,
        finished: 1,
        data: [
          {
            id: '01M5C69MG6RAK9DTHH9X1NAF43',
            status: 'failed',
            error: { message: 'Function column "Find phone numbers": Find phone numbers: Not enough Clay credits 😢' },
          },
        ],
      },
    },
    price: { type: 'PER_CALL', amount: { value: 0.568, currency: 'USD' } },
    billing: { reportedCost: { currency: 'USD', value: 0, unit: 'MICRO_DOLLAR' } },
    resultCount: 0,
    billedUnits: 0,
    createdAt: '2026-10-24T18:02:11.000Z',
    completedAt: '2026-10-24T18:02:19.000Z',
    hints: {
      'inspect the endpoint': 'monid inspect -p clay -e /enrichment/mobile-phone',
      'find other endpoints': "monid discover -q '<QUERY>'",
      'run again': "monid run -p clay -e /enrichment/mobile-phone -i '<BODY>' --query '<QUERY_PARAMS>' --path '<PATH_PARAMS>'",
    },
  };

  it('returns a 403 run body as the run, with the provider error', async () => {
    stubFetch(JSON.stringify(RUN_403), 403, 'application/json');

    const out = await api.run('contactout', '/v1/email/verify', { email: 'a@b.co' });
    expect(out).toEqual(RUN_403);
  });

  it('returns a 502 run body as the run, with the provider error', async () => {
    stubFetch(JSON.stringify(RUN_502), 502, 'application/json');

    const out = await api.run('clay', '/enrichment/mobile-phone', { name: 'x' });
    expect(out).toEqual(RUN_502);
  });
});

describe('MonidAPI rate limiting (429)', () => {
  function stub429(headers: Record<string, string>, body = '{"code":429,"message":"Rate limited. Retry after 37s.","errorCode":"RATE_LIMITED"}') {
    globalThis.fetch = (async () => new Response(body, { status: 429, headers })) as typeof fetch;
  }
  const caught = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as MonidError);

  it('carries Retry-After and labels a run by provider + endpoint', async () => {
    stub429({ 'Retry-After': '37', 'RateLimit-Limit': '60', 'RateLimit-Remaining': '0', 'RateLimit-Reset': '37' });
    const err = (await caught(api.run('tinyfish', '/search')))!;
    expect(err.code).toBe('RATE_LIMITED');
    expect(err.statusCode).toBe(429);
    expect(err.retryAfterSec).toBe(37);
    expect(err.limitedOn).toBe('tinyfish /search');
    expect(err.rateLimit).toEqual({ limit: 60, remaining: 0, reset: 37 });
  });

  it('has no rateLimit without usable limit headers', async () => {
    stub429({ 'Retry-After': '5', 'X-RateLimit-Scope': 'workspace' });
    expect((await caught(api.discover('x')))!.rateLimit).toBeUndefined();
    stub429({ 'Retry-After': '5' });
    expect((await caught(api.discover('x')))!.rateLimit).toBeUndefined();
  });

  it('prefers RateLimit-* over X-RateLimit-* and skips values that are not numbers', async () => {
    stub429({ 'RateLimit-Limit': '100', 'X-RateLimit-Limit': '10', 'X-RateLimit-Reset': '5', 'RateLimit-Remaining': 'n/a' });
    expect((await caught(api.discover('x')))!.rateLimit).toEqual({ limit: 100, reset: 5 });
  });

  it('keeps rate-limit headers off errors that are not a 429', async () => {
    globalThis.fetch = (async () =>
      new Response('{"code":404,"message":"Not found","errorCode":"NOT_FOUND"}', {
        status: 404,
        headers: { 'RateLimit-Limit': '60', 'RateLimit-Remaining': '59' },
      })) as typeof fetch;
    const err = (await caught(api.discover('x')))!;
    expect(err.statusCode).toBe(404);
    expect(err.rateLimit).toBeUndefined();
  });

  it('labels discover / inspect by command, other calls by route', async () => {
    stub429({ 'Retry-After': '5' });
    expect((await caught(api.discover('x')))!.limitedOn).toBe('discover');
    expect((await caught(api.inspect('exa', '/search')))!.limitedOn).toBe('inspect');
    expect((await caught(api.getRun('01ABC')))!.limitedOn).toBe('GET /v1/runs/01ABC');
  });

  it('a non-JSON 429 body (edge firewall) still yields RATE_LIMITED and the wait', async () => {
    stub429({ 'Retry-After': '10' }, '<html>Too many requests</html>');
    const err = (await caught(api.discover('x')))!;
    expect(err.code).toBe('RATE_LIMITED');
    expect(err.message).toBe('HTTP 429');
    expect(err.retryAfterSec).toBe(10);
  });

  it('accepts an HTTP-date Retry-After', () => {
    const now = Date.parse('2026-11-02T12:00:00Z');
    expect(retryAfterSeconds('Sun, 02 Nov 2026 12:00:37 GMT', now)).toBe(37);
    expect(retryAfterSeconds('Sun, 02 Nov 2026 11:59:00 GMT', now)).toBe(0); // in the past
    expect(retryAfterSeconds('not a date', now)).toBeUndefined();
    expect(retryAfterSeconds('', now)).toBeUndefined();
    expect(retryAfterSeconds('2.2', now)).toBe(3);
  });
});

describe('MonidAPI discover tag filter and tags()', () => {
  function capture(response: unknown) {
    const sent: { url?: string; method?: string; body?: unknown; auth?: string | null } = {};
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      sent.url = url;
      sent.method = init?.method;
      sent.body = init?.body ? JSON.parse(String(init.body)) : undefined;
      sent.auth = new Headers(init?.headers).get('authorization');
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    return sent;
  }
  const empty = { results: [], query: 'x', count: 0 };

  it('sends tags / excludeTags only when given', async () => {
    let sent = capture(empty);
    await api.discover('web search', undefined, undefined, undefined, {
      tags: ['free', 'promotion'],
      excludeTags: ['no-markup'],
    });
    expect(sent.body).toEqual({
      query: 'web search',
      tags: ['free', 'promotion'],
      excludeTags: ['no-markup'],
    });

    sent = capture(empty);
    await api.discover('web search', undefined, undefined, undefined, { tags: [], excludeTags: undefined });
    expect(sent.body).toEqual({ query: 'web search' });
  });

  it('tags() GETs /public/v1/tags without a key when none is set', async () => {
    const body = { tags: [{ tag: 'free', description: '$0.' }] };
    const sent = capture(body);
    const out = await new MonidAPI({ apiKey: '', baseUrl: 'https://api.example.test' }).tags();
    expect(sent.method).toBe('GET');
    expect(sent.url).toBe('https://api.example.test/public/v1/tags');
    expect(sent.auth).toBeNull();
    expect(out).toEqual(body);
  });
});

describe('MonidAPI run with an Idempotency-Key (MON-1090)', () => {
  const fast = { apiKey: 'test-key', baseUrl: 'https://api.example.test', retryDelayMs: 0 };
  const RUN = {
    runId: '01RUNEXAMPLE0000000000000',
    provider: 'p',
    endpoint: '/e',
    status: 'COMPLETED',
    output: { ok: true },
    providerResponse: { httpStatus: 200 },
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });
  const gateway504 = () =>
    new Response('<html><body>504 Gateway Timeout</body></html>', {
      status: 504,
      headers: { 'content-type': 'text/html' },
    });

  /** Record each request's Idempotency-Key, answer from `answers` in order. */
  function sequence(answers: Array<() => Response>): Array<string | null> {
    const keys: Array<string | null> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      keys.push(new Headers(init?.headers).get('idempotency-key'));
      const next = answers[Math.min(keys.length - 1, answers.length - 1)];
      return next();
    }) as typeof fetch;
    return keys;
  }

  it('sends the key as the Idempotency-Key header', async () => {
    const keys = sequence([() => json(RUN)]);
    await new MonidAPI(fast).run('p', '/e', { q: 'x' }, undefined, undefined, { idempotencyKey: 'k-1' });
    expect(keys).toEqual(['k-1']);
  });

  it('repeats a keyed run after the edge 504s, with the SAME key, and returns the run', async () => {
    // The edge gives a sync run 120 s; the run went on and completed. The
    // repeat with the same key is answered with that run, not a new one.
    const keys = sequence([gateway504, () => json(RUN)]);
    const out = await new MonidAPI(fast).run('p', '/e', { q: 'x' }, undefined, undefined, {
      idempotencyKey: 'k-504',
    });
    expect(out).toEqual(RUN as never);
    expect(keys).toEqual(['k-504', 'k-504']);
  });

  it('repeats a keyed run after the socket drops', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls === 1) {
        throw new TypeError('fetch failed', {
          cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
        });
      }
      return json(RUN);
    }) as typeof fetch;
    const out = await new MonidAPI(fast).run('p', '/e', undefined, undefined, undefined, { idempotencyKey: 'k' });
    expect(out).toEqual(RUN as never);
    expect(calls).toBe(2);
  });

  it('repeats on 409 IDEMPOTENCY_KEY_IN_USE (first request still starting)', async () => {
    const keys = sequence([
      () => json({ code: 409, message: 'in use', errorCode: 'IDEMPOTENCY_KEY_IN_USE' }, 409),
      () => json(RUN),
    ]);
    await new MonidAPI(fast).run('p', '/e', undefined, undefined, undefined, { idempotencyKey: 'k' });
    expect(keys.length).toBe(2);
  });

  it('does not repeat a provider 504 that came back as the run body', async () => {
    const provider504 = { ...RUN, providerResponse: { httpStatus: 504, error: 'upstream timeout' } };
    const keys = sequence([() => json(provider504, 504)]);
    const out = await new MonidAPI(fast).run('p', '/e', undefined, undefined, undefined, { idempotencyKey: 'k' });
    expect(out).toEqual(provider504 as never);
    expect(keys.length).toBe(1);
  });

  it('does not repeat a final answer (422 IDEMPOTENCY_KEY_REUSED)', async () => {
    const keys = sequence([
      () => json({ code: 422, message: 'reused', errorCode: 'IDEMPOTENCY_KEY_REUSED' }, 422),
    ]);
    const err = await new MonidAPI(fast)
      .run('p', '/e', undefined, undefined, undefined, { idempotencyKey: 'k' })
      .then(() => null, (e: unknown) => e);
    expect((err as MonidError).code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(keys.length).toBe(1);
  });

  it('gives up after the retries and names the key to recover the run with', async () => {
    const keys = sequence([gateway504]);
    const err = await new MonidAPI(fast)
      .run('p', '/e', undefined, undefined, undefined, { idempotencyKey: 'k-final' })
      .then(() => null, (e: unknown) => e);
    expect(keys.length).toBe(3);
    expect((err as MonidError).statusCode).toBe(504);
    expect((err as MonidError).idempotencyKey).toBe('k-final');
  });

  it('a dropped keyed run tells the user to repeat it with the key', async () => {
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      });
    }) as typeof fetch;
    const err = await new MonidAPI(fast)
      .run('p', '/e', undefined, undefined, undefined, { idempotencyKey: 'k-net' })
      .then(() => null, (e: unknown) => e);
    expect((err as MonidError).code).toBe('NETWORK_ERROR');
    expect((err as MonidError).message).toContain("--idempotency-key 'k-net'");
    expect((err as MonidError).idempotencyKey).toBe('k-net');
  });

  it('a poll (GET) that hits a gateway 504 is retried', async () => {
    const keys = sequence([gateway504, () => json(RUN)]);
    const out = await new MonidAPI(fast).getRun(RUN.runId);
    expect(out).toEqual(RUN as never);
    expect(keys.length).toBe(2);
  });

  it('does not sleep through a long Retry-After on a 503', async () => {
    const keys = sequence([
      () => json({ code: 503, message: 'provisioning', errorCode: 'SERVICE_UNAVAILABLE' }, 503, { 'retry-after': '30' }),
    ]);
    const err = await new MonidAPI(fast).whoami().then(() => null, (e: unknown) => e);
    expect((err as MonidError).statusCode).toBe(503);
    expect((err as MonidError).retryAfterSec).toBe(30);
    expect(keys.length).toBe(1);
  });

  /** An error answer whose body stream drops after the headers. */
  const droppedErrorBody = (status: number, headers: Record<string, string> = {}) => () =>
    ({
      ok: false,
      status,
      headers: new Headers(headers),
      text: async () => {
        throw new TypeError('terminated');
      },
    }) as unknown as Response;

  it('keeps the status and Retry-After of a 503 whose body dropped, and does not retry it', async () => {
    const keys = sequence([droppedErrorBody(503, { 'retry-after': '30' })]);
    const err = await new MonidAPI(fast)
      .run('p', '/e', undefined, undefined, undefined, { idempotencyKey: 'k-503' })
      .then(() => null, (e: unknown) => e);
    expect((err as MonidError).statusCode).toBe(503);
    expect((err as MonidError).retryAfterSec).toBe(30);
    expect((err as MonidError).idempotencyKey).toBe('k-503');
    expect(keys.length).toBe(1);
  });

  it('does not retry a 400 whose body dropped, and keeps it a 400', async () => {
    const keys = sequence([droppedErrorBody(400)]);
    const err = await new MonidAPI(fast)
      .run('p', '/e', undefined, undefined, undefined, { idempotencyKey: 'k' })
      .then(() => null, (e: unknown) => e);
    expect((err as MonidError).statusCode).toBe(400);
    expect((err as MonidError).code).not.toBe('NETWORK_ERROR');
    expect(keys.length).toBe(1);
  });

  it('keeps the key on a 2xx that is not JSON', async () => {
    sequence([() => new Response('{"runId": "01', { status: 200 })]);
    const err = await new MonidAPI(fast)
      .run('p', '/e', undefined, undefined, undefined, { idempotencyKey: 'k-bad' })
      .then(() => null, (e: unknown) => e);
    expect((err as MonidError).code).toBe('INVALID_RESPONSE');
    expect((err as MonidError).idempotencyKey).toBe('k-bad');
  });
});

describe('MonidAPI server-side run wait (Prefer)', () => {
  const fast = { apiKey: 'test-key', baseUrl: 'https://api.example.test', retryDelayMs: 0 };
  const running = '{"runId":"r1","status":"RUNNING"}';

  /** Record each attempt's Prefer header and abort signal. */
  function recordFetch(answer: (n: number) => Response | Promise<Response>) {
    const seen: { prefer: string | null; signal?: AbortSignal | null }[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      seen.push({ prefer: new Headers(init.headers).get('prefer'), signal: init.signal });
      return answer(seen.length);
    }) as typeof fetch;
    return seen;
  }

  it('getRun with a wait sends Prefer: wait=<seconds left> and reports Preference-Applied', async () => {
    const seen = recordFetch(() => new Response(running, { headers: { 'Preference-Applied': 'wait=90' } }));
    let info: { preferenceApplied?: number; tookMs: number } | undefined;
    await new MonidAPI(fast).getRun('r1', { wait: { until: Date.now() + 120_000, onAnswer: (i) => { info = i; } } });
    expect(seen[0].prefer).toBe('wait=120');
    expect(info?.preferenceApplied).toBe(90);
  });

  it('a missing Preference-Applied (an older server) is undefined, not an error', async () => {
    recordFetch(() => new Response(running));
    let info: { preferenceApplied?: number } | undefined;
    const r = await new MonidAPI(fast).getRun('r1', { wait: { until: Date.now() + 5_000, onAnswer: (i) => { info = i; } } });
    expect(r.status).toBe('RUNNING');
    expect(info).toBeDefined();
    expect(info?.preferenceApplied).toBeUndefined();
  });

  it('a retry asks for the time left then, never the whole wait again', async () => {
    const seen = recordFetch(async (n) => {
      if (n === 1) {
        await Bun.sleep(1100);
        return new Response('<html>504</html>', { status: 504, headers: { 'content-type': 'text/html' } });
      }
      return new Response(running);
    });
    await new MonidAPI(fast).getRun('r1', { wait: { until: Date.now() + 3_000 } });
    expect(seen.map((s) => s.prefer)).toEqual(['wait=3', 'wait=2']);
  });

  it("each attempt's own timeout is longer than its wait (wait + 30 s), and one ask is bounded", async () => {
    const seen = recordFetch(() => new Response(running));
    const t0 = Date.now();
    await new MonidAPI(fast).getRun('r1', { wait: { until: t0 + 10_000 } });
    await new MonidAPI(fast).getRun('r1', { wait: { until: t0 + 3_600_000 } });
    expect(seen[0].signal).toBeInstanceOf(AbortSignal);
    expect(seen[0].signal?.aborted).toBe(false);
    expect(seen[1].prefer).toBe(`wait=${MAX_REQUEST_WAIT_SEC}`);
  });

  it('respondAsync sends Prefer: respond-async; no wait sends no Prefer', async () => {
    const seen = recordFetch(() => new Response(running, { status: 202 }));
    await new MonidAPI(fast).run('p', '/e', undefined, undefined, undefined, { wait: { respondAsync: true } });
    await new MonidAPI(fast).run('p', '/e');
    await new MonidAPI(fast).getRun('r1');
    expect(seen.map((s) => s.prefer)).toEqual(['respond-async', null, null]);
    expect(seen[1].signal ?? undefined).toBeUndefined();
  });

  it.each([
    ['wait=90', 90],
    ['wait=0', 0],
    ['respond-async, wait=30', 30],
    ['respond-async', undefined],
    [null, undefined],
    ['', undefined],
  ])('preferenceAppliedWait(%p) is %p', (v, n) => {
    expect(preferenceAppliedWait(v)).toBe(n);
  });
});
