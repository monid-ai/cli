import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { carryRateLimit } from '../../src/commands/run.js';

const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));

// The sync POST /v1/run answer under test, set per case.
let reply: { status: number; body: unknown; headers?: Record<string, string> } = { status: 200, body: {} };
// Optional answer for GET /v1/runs/:id (the --wait poll); defaults to `reply`.
let pollReply: { status: number; body: unknown } | undefined;
const server = Bun.serve({
  port: 0,
  fetch: (req) => {
    const r = req.method === 'GET' && pollReply ? pollReply : reply;
    return Response.json(r.body, { status: r.status, headers: req.method === 'POST' ? reply.headers : undefined });
  },
});
afterAll(() => server.stop(true));

/** A config dir holding one active key, with the update check fresh. */
function configHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'monid-test-'));
  mkdirSync(join(home, 'monid'));
  writeFileSync(
    join(home, 'monid', 'config.yaml'),
    `active_key: test\nlast_update_check: "${new Date().toISOString()}"\n`,
  );
  writeFileSync(
    join(home, 'monid', 'credentials.yaml'),
    'keys:\n  test:\n    key: monid_test_key\n    prefix: monid_te\n    added_at: "2026-10-27T00:00:00Z"\n',
  );
  return home;
}

async function run(
  status: number,
  body: unknown,
  ...extra: string[]
): Promise<{ code: number; out: string; err: string }> {
  return runWithHeaders(status, body, undefined, ...extra);
}

async function runWithHeaders(
  status: number,
  body: unknown,
  headers: Record<string, string> | undefined,
  ...extra: string[]
): Promise<{ code: number; out: string; err: string }> {
  reply = { status, body, headers };
  const proc = Bun.spawn([process.execPath, ENTRY, 'run', '-p', 'contactout', '-e', '/v1/email/verify', ...extra], {
    env: {
      ...process.env,
      XDG_CONFIG_HOME: configHome(),
      MONID_API_BASE_URL: `http://localhost:${server.port}`,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { code: await proc.exited, out, err };
}

// Shape of the API's sync COMPLETED body (prod run 01M4Z0C45J63GV8C76P6YJRFTK).
const completed = (httpStatus: number, error?: unknown) => ({
  runId: '01M4Z0C45J63GV8C76P6YJRFTK',
  provider: 'contactout',
  endpoint: '/v1/email/verify',
  status: 'COMPLETED',
  output: null,
  providerResponse: { httpStatus, ...(error ? { error } : {}) },
  billing: { reportedCost: { currency: 'USD', value: 0, unit: 'MICRO_DOLLAR' } },
  createdAt: '2026-10-15T05:25:47.649Z',
  completedAt: '2026-10-15T05:25:48.178Z',
});

describe('monid run: exit code of a sync run', () => {
  it('a provider refusal prints the run and its reason, and exits 1', async () => {
    const { code, out, err } = await run(403, completed(403, { message: "You're out of credits", status_code: 403 }));
    expect(out).toContain('01M4Z0C45J63GV8C76P6YJRFTK');
    expect(out).toContain("You're out of credits");
    // Not a green "Run completed" line: the spinner names the provider error.
    expect(out + err).toContain('provider error 403');
    expect(out + err).not.toMatch(/Run completed: 01M4Z/);
    expect(code).toBe(1);
  });

  it('a timed-out run exits 1', async () => {
    const { code, err } = await run(408, { ...completed(200), status: 'TIMED_OUT', providerResponse: undefined });
    expect(code).toBe(1);
    expect(err).not.toContain('monid: error'); // exit 1 by status, not by a crash
  });

  it('a provider 2xx exits 0', async () => {
    const { code, out } = await run(200, completed(200));
    expect(out).toContain('Outcome:  SUCCEEDED');
    expect(code).toBe(0);
  });

  it('a provider 503 exits 1', async () => {
    const { code, out, err } = await run(503, completed(503, { message: 'upstream down' }));
    expect(out).toContain('Status:   COMPLETED');
    expect(out).toContain('Outcome:  FAILED');
    expect(err).toContain('Run completed with provider error 503: 01M4Z0C45J63GV8C76P6YJRFTK');
    expect(code).toBe(1);
  });

  it('a provider error body under a 2xx exits 1, in words that fit the 2xx', async () => {
    const { code, out, err } = await run(200, completed(200, { message: "You're out of credits" }));
    expect(out).toContain('Outcome:  FAILED');
    expect(out).toContain("You're out of credits");
    expect(err).toContain('Run completed with provider error (HTTP 200): 01M4Z0C45J63GV8C76P6YJRFTK');
    expect(code).toBe(1);
  });

  it('a STOPPED run is shown as a failure and exits 1', async () => {
    const { code, out, err } = await run(200, { ...completed(200), status: 'STOPPED', providerResponse: {} });
    expect(out).toContain('Status:   STOPPED');
    expect(out).toContain('Outcome:  FAILED');
    // failSpinner's line: succeedSpinner prints nothing without a terminal.
    expect(err).toContain('✖ Run stopped: 01M4Z0C45J63GV8C76P6YJRFTK');
    expect(err).not.toContain('monid: error'); // exit 1 by outcome, not by a crash
    expect(code).toBe(1);
  });

  it('a STOPPED run reached through --wait exits 1 too', async () => {
    pollReply = { status: 200, body: { ...completed(200), status: 'STOPPED', providerResponse: {} } };
    try {
      const { code, err } = await run(202, { ...completed(200), status: 'RUNNING', providerResponse: undefined }, '-w', '30');
      expect(code).toBe(1);
      expect(err).not.toContain('monid: error');
    } finally {
      pollReply = undefined;
    }
  });

  it("the API's own outcome decides the exit code when it sent one", async () => {
    expect((await run(200, { ...completed(200), outcome: 'FAILED' })).code).toBe(1);
    expect((await run(200, { ...completed(200), outcome: 'SUCCEEDED' })).code).toBe(0);
  });

  it('--json carries outcome only when the API sent it', async () => {
    const sent = await run(200, { ...completed(200), outcome: 'SUCCEEDED' }, '-j');
    expect(JSON.parse(sent.out).outcome).toBe('SUCCEEDED');
    const absent = await run(503, completed(503, { message: 'upstream down' }), '-j');
    expect(JSON.parse(absent.out)).not.toHaveProperty('outcome');
    expect(absent.code).toBe(1);
  });

  it('a refusal reached through --wait exits 1 too', async () => {
    // POST answers 202 RUNNING (async endpoint); the poll returns the refusal.
    pollReply = { status: 200, body: completed(403, { message: 'blocked by site' }) };
    try {
      const { code, out, err } = await run(202, { ...completed(200), status: 'RUNNING', providerResponse: undefined }, '-w', '30');
      expect(out).toContain('blocked by site');
      expect(err).not.toContain('monid: error');
      expect(code).toBe(1);
    } finally {
      pollReply = undefined;
    }
  });

  it('a TIMED_OUT reached through --wait exits 1 too', async () => {
    pollReply = { status: 200, body: { ...completed(200), status: 'TIMED_OUT', providerResponse: undefined } };
    try {
      const { code, err } = await run(202, { ...completed(200), status: 'RUNNING', providerResponse: undefined }, '-w', '30');
      expect(code).toBe(1);
      expect(err).not.toContain('monid: error'); // exit 1 by status, not by a crash
    } finally {
      pollReply = undefined;
    }
  });

  it('a 2xx reached through --wait exits 0', async () => {
    pollReply = { status: 200, body: completed(200) };
    try {
      const { code } = await run(202, { ...completed(200), status: 'RUNNING', providerResponse: undefined }, '-w', '30');
      expect(code).toBe(0);
    } finally {
      pollReply = undefined;
    }
  });

  it('a FAILED run reached through --wait exits 1', async () => {
    pollReply = { status: 200, body: { ...completed(200), status: 'FAILED', providerResponse: undefined, error: 'pipeline crashed' } };
    try {
      const { code, err } = await run(202, { ...completed(200), status: 'RUNNING', providerResponse: undefined }, '-w', '30');
      expect(code).toBe(1);
      expect(err).not.toContain('monid: error');
    } finally {
      pollReply = undefined;
    }
  });

  // A workspace control (wallet balance, budget, run cap) stopped the run
  // before it ran. Terminal, nothing was done: scripts must not carry on.
  const blocked = {
    ...completed(200),
    status: 'BLOCKED',
    providerResponse: undefined,
    controls: [
      {
        controlId: 'WALLET_BALANCE',
        controlType: 'WORKSPACE_WALLET_BALANCE',
        requiredAmount: 0.3,
        snapshot: {
          type: 'WORKSPACE_WALLET_BALANCE',
          limitAmount: 0.1,
          availableAmount: 0.1,
          heldAmount: 0,
          syncedAt: '2026-07-11T00:00:00.000Z',
        },
      },
    ],
  };

  it('a BLOCKED run prints the blocking control and exits 1', async () => {
    const { code, out, err } = await run(200, blocked);
    expect(out + err).toContain('Run blocked: 01M4Z0C45J63GV8C76P6YJRFTK');
    expect(out).toContain('Wallet Balance');
    expect(err).not.toContain('monid: error'); // exit 1 by status, not by a crash
    expect(code).toBe(1);
  });

  it('a BLOCKED run reached through --wait exits 1 too', async () => {
    pollReply = { status: 200, body: blocked };
    try {
      const { code, err } = await run(202, { ...completed(200), status: 'RUNNING', providerResponse: undefined }, '-w', '30');
      expect(code).toBe(1);
      expect(err).not.toContain('monid: error');
    } finally {
      pollReply = undefined;
    }
  });

  it('a BLOCKED run in --json still prints the full run and exits 1', async () => {
    const { code, out } = await run(200, blocked, '-j');
    expect(JSON.parse(out).status).toBe('BLOCKED');
    expect(code).toBe(1);
  });

  it('a --wait timeout is a pending result, not an error: names the run, how to resume, exits 0', async () => {
    // POST /v1/run and every GET /v1/runs/:id answer RUNNING; -w 1 times out
    // after the first 1 s backoff sleep. (-w 0 is falsy and means "don't wait".)
    const { code, out, err } = await run(202, { ...completed(200), status: 'RUNNING', providerResponse: undefined }, '-w', '1');
    expect(code).toBe(0);
    expect(err).not.toContain('monid: error');
    expect(out).toContain('Status:   RUNNING');
    expect(out).toContain('Outcome:  PENDING');
    expect(out).toContain('Still RUNNING after 1s');
    expect(out).toContain("monid runs get -r '01M4Z0C45J63GV8C76P6YJRFTK' -w");
    expect(out).not.toContain('Run completed');
  });

  it('a --wait timeout with -o puts the output path in the resume command', async () => {
    const { code, out } = await run(202, { ...completed(200), status: 'RUNNING', providerResponse: undefined }, '-w', '1', '-o', '/tmp/monid-pending-out.json');
    expect(code).toBe(0);
    expect(out).toContain("monid runs get -r '01M4Z0C45J63GV8C76P6YJRFTK' -w -o '/tmp/monid-pending-out.json'");
  });

  it('a --wait timeout in --json is a pending envelope with runId, status and resume', async () => {
    const { code, out, err } = await run(202, { ...completed(200), status: 'RUNNING', providerResponse: undefined }, '-w', '1', '-j');
    expect(code).toBe(0);
    expect(err).toBe('');
    const parsed = JSON.parse(out);
    expect(parsed.error).toBeUndefined();
    expect(parsed.pending).toBe(true);
    expect(parsed.runId).toBe('01M4Z0C45J63GV8C76P6YJRFTK');
    expect(parsed.status).toBe('RUNNING');
    expect(parsed.waitedSec).toBe(1);
    expect(parsed.resume).toBe("monid runs get -r '01M4Z0C45J63GV8C76P6YJRFTK' -w");
  });

  it('runs get -w that times out is pending too', async () => {
    reply = { status: 200, body: { ...completed(200), status: 'RUNNING', providerResponse: undefined } };
    const proc = Bun.spawn([process.execPath, ENTRY, 'runs', 'get', '-r', '01M4Z0C45J63GV8C76P6YJRFTK', '-w', '1', '-j'], {
      env: { ...process.env, XDG_CONFIG_HOME: configHome(), MONID_API_BASE_URL: `http://localhost:${server.port}` },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const parsed = JSON.parse(out);
    expect(parsed.pending).toBe(true);
    expect(parsed.status).toBe('RUNNING');
    expect(parsed.error).toBeUndefined();
  });
});

describe('monid run: input placed under the wrong flag', () => {
  const missingQ = { code: 400, message: 'Invalid input: queryParams.q: expected string, received undefined' };

  it('a 400 naming queryParams.q after -i points at --query', async () => {
    const { code, err } = await run(400, missingQ, '-i', '{"q": "shoes"}');
    expect(code).toBe(1);
    expect(err).toContain('queryParams.q');
    expect(err).toContain(`--query '{"q": ...}' (or --query-file)`);
    expect(err).toContain('-i is the request body');
  });

  it('is also in the --json error message', async () => {
    const { out } = await run(400, missingQ, '-i', '{"q": "shoes"}', '-j');
    expect(JSON.parse(out).error.message).toContain('--query');
  });

  it('adds nothing when --query or --query-file was already passed', async () => {
    expect((await run(400, missingQ, '--query', '{"x": 1}')).err).not.toContain('Hint:');
    const path = join(mkdtempSync(join(tmpdir(), 'monid-input-')), 'q.json');
    writeFileSync(path, '{"x": 1}');
    expect((await run(400, missingQ, '--query-file', path)).err).not.toContain('Hint:');
  });

  it('-i with a file path says to use -f', async () => {
    const { code, err } = await run(200, {}, '-i', 'input.json');
    expect(code).toBe(1);
    expect(err).toContain('Invalid JSON for -i');
    expect(err).toContain('-f <path>');
  });

  it('--query with an existing file names --query-file and quotes the path', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'monid-input-')), 'my query.json');
    writeFileSync(path, '{"q": "a"}');
    const { code, err } = await run(200, {}, '--query', path);
    expect(code).toBe(1);
    expect(err).toContain('is a file, and --query takes the JSON itself');
    expect(err).toContain(`--query-file '${path}'`);
  });
});

describe('monid run -f: input file encoding', () => {
  it('accepts a body file that starts with a UTF-8 BOM', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'monid-input-')), 'in.json');
    writeFileSync(path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"email":"a@b.co"}')]));
    const { code, err } = await run(200, completed(200), '-f', path);
    expect(err).not.toContain('input file');
    expect(code).toBe(0);
  });
});

// The API sends the binding limit's quota on every allowed POST /v1/run as
// `RateLimit-*` headers (prod: a free sft call answered 50 / 49 / 1680).
// Agents running batches against a shared free cap need it BEFORE the 429.
describe('monid run: remaining quota from RateLimit-* headers', () => {
  const quotaHeaders = { 'RateLimit-Limit': '50', 'RateLimit-Remaining': '49', 'RateLimit-Reset': '1680' };

  it('--json carries rateLimit {limit, remaining, reset}', async () => {
    const { code, out } = await runWithHeaders(200, completed(200), quotaHeaders, '--json');
    expect(code).toBe(0);
    expect(JSON.parse(out).rateLimit).toEqual({ limit: 50, remaining: 49, reset: 1680 });
  });

  it('the human output names what is left and when more comes', async () => {
    const { code, out } = await runWithHeaders(200, completed(200), quotaHeaders);
    expect(code).toBe(0);
    expect(out).toContain('Rate limit: 49 of 50 left, more in 28m');
  });

  it('after --wait, the quota of the run call is kept', async () => {
    pollReply = { status: 200, body: completed(200) };
    try {
      const { code, out } = await runWithHeaders(
        202,
        { runId: '01M4Z0C45J63GV8C76P6YJRFTK', status: 'RUNNING', provider: 'contactout', endpoint: '/v1/email/verify' },
        quotaHeaders,
        '-w',
        '30',
        '--json',
      );
      expect(code).toBe(0);
      const { reset, ...rest } = JSON.parse(out).rateLimit;
      expect(rest).toEqual({ limit: 50, remaining: 49 });
      // `reset` is seconds from now: the time spent waiting comes off it.
      expect(reset).toBeLessThanOrEqual(1680);
      expect(reset).toBeGreaterThan(1670);
    } finally {
      pollReply = undefined;
    }
  });

  it('a run still going when --wait runs out keeps the quota too', async () => {
    const running = { runId: '01M4Z0C45J63GV8C76P6YJRFTK', status: 'RUNNING', provider: 'contactout', endpoint: '/v1/email/verify' };
    pollReply = { status: 200, body: running };
    try {
      const { code, out } = await runWithHeaders(202, running, quotaHeaders, '-w', '1', '--json');
      expect(code).toBe(0);
      const doc = JSON.parse(out);
      expect(doc.pending).toBe(true);
      expect(doc.rateLimit.remaining).toBe(49);
    } finally {
      pollReply = undefined;
    }
  });

  it('carryRateLimit takes the time waited off reset, never below 0', () => {
    expect(carryRateLimit({ limit: 50, remaining: 49, reset: 30 }, 90_000)).toEqual({ limit: 50, remaining: 49, reset: 0 });
    expect(carryRateLimit({ limit: 50, remaining: 49, reset: 1680 }, 61_500)).toEqual({ limit: 50, remaining: 49, reset: 1619 });
    expect(carryRateLimit({ remaining: 3 }, 5_000)).toEqual({ remaining: 3 });
  });

  it('no headers → no rateLimit field and no line', async () => {
    const json = await run(200, completed(200), '--json');
    expect(JSON.parse(json.out).rateLimit).toBeUndefined();
    const human = await run(200, completed(200));
    expect(human.out).not.toContain('Rate limit:');
  });
});

// The server-side run wait (RFC 7240 `Prefer: wait=N`): the CLI says how long
// the server may hold the run request, and reads `Preference-Applied`.
describe('monid run: Prefer and the server-side wait', () => {
  const running = { runId: '01RUNWAIT', provider: 'contactout', endpoint: '/v1/email/verify', status: 'RUNNING' };
  const done = { ...completed(200), runId: '01RUNWAIT' };
  let seen: { method: string; prefer: string | null }[] = [];
  let handle: (req: Request, n: number) => Response | Promise<Response> = () => Response.json(done);
  const fake = Bun.serve({
    port: 0,
    fetch: (req) => {
      seen.push({ method: req.method, prefer: req.headers.get('prefer') });
      return handle(req, seen.length);
    },
  });
  afterAll(() => fake.stop(true));

  async function cli(...args: string[]): Promise<{ code: number; out: string; err: string }> {
    seen = [];
    const proc = Bun.spawn([process.execPath, ENTRY, 'run', '-p', 'contactout', '-e', '/v1/email/verify', ...args], {
      env: { ...process.env, XDG_CONFIG_HOME: configHome(), MONID_API_BASE_URL: `http://localhost:${fake.port}` },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code: await proc.exited, out, err };
  }

  it('run -w 20 sends Prefer: wait=20 on the POST, and one request when the run finished', async () => {
    handle = () => Response.json(done, { headers: { 'Preference-Applied': 'wait=20' } });
    const { code, out } = await cli('-w', '20');
    expect(seen).toEqual([{ method: 'POST', prefer: 'wait=20' }]);
    expect(out).toContain('Outcome:  SUCCEEDED');
    expect(code).toBe(0);
  });

  it('run -w N goes on with GET and the time left when the POST answers 202', async () => {
    handle = (req) =>
      req.method === 'POST'
        ? Response.json(running, { status: 202, headers: { 'Preference-Applied': 'wait=0' } })
        : Response.json(done, { headers: { 'Preference-Applied': 'wait=5' } });
    const { code, out } = await cli('-w', '20');
    expect(seen.map((s) => s.method)).toEqual(['POST', 'GET']);
    expect(seen[0].prefer).toBe('wait=20');
    // The time left before the same deadline (a 1 s floor between requests).
    expect(seen[1].prefer).toMatch(/^wait=(19|20)$/);
    expect(out).toContain('Outcome:  SUCCEEDED');
    expect(code).toBe(0);
  });

  it('run --no-wait sends Prefer: respond-async and prints the pending run at once', async () => {
    handle = () => Response.json({ ...running, hints: { 'Get the result': 'monid runs get -r 01RUNWAIT --wait 90' } }, { status: 202 });
    const { code, out } = await cli('--no-wait');
    expect(seen).toEqual([{ method: 'POST', prefer: 'respond-async' }]);
    expect(out).toContain('Run ID: 01RUNWAIT');
    expect(out).toContain('monid runs get -r 01RUNWAIT --wait 90');
    expect(code).toBe(0);
  });

  it.each([['--no-wait', '-w', '5'], ['-w', '5', '--no-wait']])('run %s %s %s is a usage error, nothing sent', async (...flags) => {
    const { code, err } = await cli(...flags);
    expect(code).not.toBe(0);
    expect(err).toContain('--no-wait and -w/--wait cannot be used together');
    expect(seen).toEqual([]);
  });

  it('run with neither flag sends no Prefer', async () => {
    handle = () => Response.json(done);
    const { code } = await cli();
    expect(seen).toEqual([{ method: 'POST', prefer: null }]);
    expect(code).toBe(0);
  });

  it('a 202 with a RUNNING run (after the server waited) prints the pending run and its hints', async () => {
    handle = () =>
      Response.json(
        { ...running, hints: { 'Get the result': 'monid runs get -r 01RUNWAIT --wait 90' } },
        { status: 202, headers: { 'Preference-Applied': 'wait=90' } },
      );
    const { code, out, err } = await cli();
    expect(out).toContain('Run ID: 01RUNWAIT');
    expect(out).toContain('Status: RUNNING');
    expect(out).toContain('monid runs get -r 01RUNWAIT --wait 90');
    expect(err).not.toContain('monid: error');
    expect(code).toBe(0);
  });

  it('a server that ignores Prefer (no Preference-Applied) still works by polling', async () => {
    handle = (req, n) =>
      req.method === 'POST'
        ? Response.json(running, { status: 202 })
        : Response.json(n >= 3 ? done : running);
    const { code, out } = await cli('-w', '20');
    expect(seen.map((s) => s.method)).toEqual(['POST', 'GET', 'GET']);
    expect(out).toContain('Outcome:  SUCCEEDED');
    expect(code).toBe(0);
  });
});
