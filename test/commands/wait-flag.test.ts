import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_WAIT_SEC, splitWaitAndRunId, waitSecondsOrRunIdType, waitSecondsType } from '../../src/utils/wait.js';

const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));

const RUN_ID = '01JGXYZABCDEFGHJKMNPQRSTVW';
const runBody = (status: string) => ({
  runId: RUN_ID,
  provider: 'prov',
  endpoint: '/search',
  status,
  output: status === 'COMPLETED' ? { ok: true } : undefined,
  providerResponse: status === 'COMPLETED' ? { httpStatus: 200 } : undefined,
  createdAt: '2026-10-15T05:25:47.649Z',
});

// Every request the CLI sent: method, path and (for POST) body.
const requests: { method: string; path: string; body?: unknown }[] = [];
const server = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const path = new URL(req.url).pathname;
    if (req.method === 'POST') {
      requests.push({ method: 'POST', path, body: await req.json() });
      return Response.json(runBody('RUNNING'), { status: 202 });
    }
    requests.push({ method: req.method, path });
    return Response.json(runBody('COMPLETED'));
  },
});
afterAll(() => server.stop(true));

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

async function monid(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  requests.length = 0;
  const env: Record<string, string | undefined> = {
    ...process.env,
    XDG_CONFIG_HOME: configHome(),
    MONID_API_BASE_URL: `http://localhost:${server.port}`,
  };
  delete env.MONID_API_KEY;
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], { env, stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

const run = (...extra: string[]) => monid('run', '-p', 'prov', '-e', '/search', ...extra);

describe('monid run -w', () => {
  it('a bare -w before another flag leaves that flag alone', async () => {
    const { code, out } = await run('-w', '-i', '{"q":"x"}', '-j');
    expect(code).toBe(0);
    expect(requests[0]).toEqual({ method: 'POST', path: '/v1/run', body: { provider: 'prov', endpoint: '/search', input: { body: { q: 'x' } } } });
    expect(requests[1]).toEqual({ method: 'GET', path: `/v1/runs/${RUN_ID}` });
    expect(JSON.parse(out).status).toBe('COMPLETED');
  });

  it('-w <seconds> still waits', async () => {
    const { code } = await run('-w', '30', '-j');
    expect(code).toBe(0);
    expect(requests.map((r) => r.method)).toEqual(['POST', 'GET']);
  });

  it('a value that is not a number fails with a hint, before any request', async () => {
    const { code, err } = await run('-w', '5s', '-j');
    expect(code).toBe(2);
    expect(err).toContain('-w/--wait takes an optional number of seconds, but got "5s"');
    expect(err).toContain(`bare -w to wait up to ${DEFAULT_WAIT_SEC}s`);
    expect(err).not.toContain('must be of type');
    // Zero and negative values are not rejected, so the hint must not say so.
    expect(err).not.toMatch(/positive|negative|zero/i);
    expect(requests).toEqual([]);
  });

  it('still parses a negative -w value as before', async () => {
    const { err } = await run('-w', '-5', '-j');
    expect(err).not.toContain('Unknown option');
    expect(requests[0]?.method).toBe('POST');
  });

  it('--help gives the default wait', async () => {
    const { out } = await run('--help');
    expect(out.replace(/\s+/g, ' ')).toContain(`A bare -w polls for up to ${DEFAULT_WAIT_SEC}s`);
  });
});

describe('monid runs get -w', () => {
  it('takes the run ID that -w swallowed', async () => {
    const { code, out, err } = await monid('runs', 'get', '-w', RUN_ID, '-j');
    expect(err).not.toContain('must be of type');
    expect(code).toBe(0);
    expect(requests).toEqual([{ method: 'GET', path: `/v1/runs/${RUN_ID}` }]);
    expect(JSON.parse(out).runId).toBe(RUN_ID);
  });

  it('still takes -w <seconds> before the run ID', async () => {
    const { code } = await monid('runs', 'get', '-w', '30', RUN_ID, '-j');
    expect(code).toBe(0);
    expect(requests).toEqual([{ method: 'GET', path: `/v1/runs/${RUN_ID}` }]);
  });

  it('a non-number with the run ID passed as well fails with the hint', async () => {
    const { code, out } = await monid('runs', 'get', '-r', RUN_ID, '-w', 'abc', '-j');
    expect(code).toBe(1);
    const { error } = JSON.parse(out);
    expect(error.code).toBe('INVALID_INPUT');
    expect(error.message).toContain('-w/--wait takes an optional number of seconds, but got "abc"');
    expect(requests).toEqual([]);
  });

  it('a non-number that is not a run ID fails with the hint, before any request', async () => {
    const { code, out } = await monid('runs', 'get', '-w', '5s', '-j');
    expect(code).toBe(1);
    const { error } = JSON.parse(out);
    expect(error.code).toBe('INVALID_INPUT');
    expect(error.message).toContain('-w/--wait takes an optional number of seconds, but got "5s"');
    expect(requests).toEqual([]);
  });

  it('--help gives the default wait and no longer warns about the swallowed ID', async () => {
    const { out } = await monid('runs', 'get', '--help');
    const text = out.replace(/\s+/g, ' ');
    expect(text).toContain(`A bare -w polls for up to ${DEFAULT_WAIT_SEC}s`);
    expect(text).not.toContain('swallow');
  });
});

describe('wait value helpers', () => {
  it('waitSecondsType reads numbers like cliffy and rejects the rest', () => {
    expect(waitSecondsType({ value: '30' })).toBe(30);
    expect(waitSecondsType({ value: '0' })).toBe(0);
    expect(waitSecondsType({ value: '-5' })).toBe(-5);
    expect(() => waitSecondsType({ value: '5s' })).toThrow('-w/--wait takes an optional number of seconds');
  });

  it('waitSecondsOrRunIdType keeps a non-number as a string', () => {
    expect(waitSecondsOrRunIdType({ value: '30' })).toBe(30);
    expect(waitSecondsOrRunIdType({ value: RUN_ID })).toBe(RUN_ID);
  });

  it('splitWaitAndRunId gives a swallowed run ID back only when none was passed', () => {
    expect(splitWaitAndRunId(RUN_ID, undefined, undefined)).toEqual({ wait: true, positional: RUN_ID });
    expect(splitWaitAndRunId(30, RUN_ID, undefined)).toEqual({ wait: 30, positional: RUN_ID });
    expect(splitWaitAndRunId(true, undefined, RUN_ID)).toEqual({ wait: true, positional: undefined });
    expect(() => splitWaitAndRunId('5s', undefined, undefined)).toThrow('but got "5s"');
    expect(() => splitWaitAndRunId('abc', RUN_ID, undefined)).toThrow('but got "abc"');
    expect(() => splitWaitAndRunId('abc', undefined, RUN_ID)).toThrow('but got "abc"');
  });
});
