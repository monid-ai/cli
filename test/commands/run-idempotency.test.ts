import { describe, it, expect, afterAll, beforeEach } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// MON-1090: a sync `monid run` the edge cut off with a 504 (or whose socket
// dropped) had still created a run, and the CLI lost it: no run id, and a
// plain retry would create and charge a second run.

const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));

const RUN = {
  runId: '01M9FGGW5Y2X766ZZCE3E3ADAF',
  provider: 'contactout',
  endpoint: '/v1/email/verify',
  status: 'COMPLETED',
  output: { ok: true },
  providerResponse: { httpStatus: 200 },
  createdAt: '2026-12-10T08:23:45.560Z',
  completedAt: '2026-12-10T08:25:50.000Z',
};

/** POST /v1/run answers, in order (the last one repeats). */
let answers: Array<() => Response> = [];
let keys: Array<string | null> = [];
const gateway504 = () =>
  new Response('<html><body>504 Gateway Timeout</body></html>', {
    status: 504,
    headers: { 'content-type': 'text/html' },
  });

const server = Bun.serve({
  port: 0,
  fetch: (req) => {
    if (req.method !== 'POST') return Response.json(RUN);
    keys.push(req.headers.get('idempotency-key'));
    return answers[Math.min(keys.length - 1, answers.length - 1)]();
  },
});
afterAll(() => server.stop(true));
beforeEach(() => {
  keys = [];
});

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

async function monidRun(...extra: string[]): Promise<{ code: number; out: string; err: string }> {
  return monidRunAt(`http://localhost:${server.port}`, ...extra);
}

async function monidRunAt(baseUrl: string, ...extra: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(
    [process.execPath, ENTRY, 'run', '-p', 'contactout', '-e', '/v1/email/verify', '-i', '{"email":"a@example.com"}', ...extra],
    {
      env: {
        ...process.env,
        XDG_CONFIG_HOME: configHome(),
        MONID_API_BASE_URL: baseUrl,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

describe('monid run: Idempotency-Key and recovery from a gateway 504', () => {
  it('sends a generated key, and recovers the run after a 504 by repeating with the same key', async () => {
    answers = [gateway504, () => Response.json(RUN)];
    const { code, out } = await monidRun('-j');
    expect(code).toBe(0);
    expect(JSON.parse(out).runId).toBe(RUN.runId);
    expect(keys.length).toBe(2);
    expect(keys[0]).toMatch(/^cli-[0-9a-f-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
  });

  it('uses --idempotency-key when given', async () => {
    answers = [() => Response.json(RUN)];
    const { code } = await monidRun('-j', '--idempotency-key', 'job-42');
    expect(code).toBe(0);
    expect(keys).toEqual(['job-42']);
  });

  it('a new call gets a new key', async () => {
    answers = [() => Response.json(RUN)];
    await monidRun('-j');
    await monidRun('-j');
    expect(keys.length).toBe(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('when every try 504s, the error names the key to recover the run with (json and text)', async () => {
    answers = [gateway504];
    const json = await monidRun('-j', '--idempotency-key', 'job-7');
    expect(json.code).toBe(1);
    const doc = JSON.parse(json.out);
    expect(doc.error.idempotencyKey).toBe('job-7');
    expect(keys).toEqual(['job-7', 'job-7', 'job-7']);

    const text = await monidRun('--idempotency-key', 'job-8');
    expect(text.code).toBe(1);
    expect(text.err).toContain('Idempotency key: job-8');
    expect(text.err).toContain("--idempotency-key 'job-8'");
  });

  it('does not add the key to errors that created nothing (400)', async () => {
    answers = [() => Response.json({ code: 400, message: 'email is required', errorCode: 'BAD_REQUEST' }, { status: 400 })];
    const { code, out } = await monidRun('-j');
    expect(code).toBe(1);
    expect(JSON.parse(out).error.idempotencyKey).toBeUndefined();
    expect(keys.length).toBe(1);
  });

  it('a 503 that asks for a long wait names the wait next to the key, in text', async () => {
    answers = [
      () => Response.json({ code: 503, message: 'provisioning', errorCode: 'SERVICE_UNAVAILABLE' }, { status: 503, headers: { 'Retry-After': '30' } }),
    ];
    const { code, err } = await monidRun('--idempotency-key', 'job-9');
    expect(code).toBe(1);
    expect(err).toContain('Idempotency key: job-9');
    expect(err).toContain("Wait 30s, then repeat the same command with --idempotency-key 'job-9'");
  });

  it('keeps the key when a 2xx answer is not JSON (the run was likely created)', async () => {
    answers = [() => new Response('{"runId": "01', { status: 200 })];
    const { code, out } = await monidRun('-j', '--idempotency-key', 'job-10');
    expect(code).toBe(1);
    const doc = JSON.parse(out);
    expect(doc.error.code).toBe('INVALID_RESPONSE');
    expect(doc.error.idempotencyKey).toBe('job-10');
  });
});

describe('monid run: a connection that never opened (MON-1547)', () => {
  // A port nothing listens on: the connect is refused, so no request is sent.
  const closed = Bun.serve({ port: 0, fetch: () => new Response('') });
  const deadUrl = `http://127.0.0.1:${closed.port}`;
  closed.stop(true);

  it('says no run was created, in json and text', async () => {
    const json = await monidRunAt(deadUrl, '-j', '--idempotency-key', 'job-11');
    expect(json.code).toBe(1);
    const doc = JSON.parse(json.out);
    expect(doc.error.code).toBe('NETWORK_ERROR');
    expect(doc.error.runCreated).toBe(false);
    expect(doc.error.idempotencyKey).toBeUndefined();
    expect(doc.error.message).toContain('no run was created');

    const text = await monidRunAt(deadUrl, '--idempotency-key', 'job-12');
    expect(text.code).toBe(1);
    expect(text.err).toContain('no run was created');
    expect(text.err).not.toContain('Idempotency key:');
  });
});
