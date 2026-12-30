import { describe, it, expect, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));

/** Run the CLI against an empty config dir: once the run ID is accepted it
 *  stops at "No active API key", before any request is sent. */
function cli(...args: string[]): string {
  const res = spawnSync(process.execPath, [ENTRY, ...args], {
    env: { ...process.env, XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'monid-test-')) },
    encoding: 'utf-8',
  });
  return res.stderr;
}

describe.each(['get', 'stop'])('monid runs %s', (sub) => {
  it('accepts the run ID as a positional', () => {
    expect(cli('runs', sub, '01RUN')).toContain('No active API key');
  });

  it('still accepts -r', () => {
    expect(cli('runs', sub, '-r', '01RUN')).toContain('No active API key');
  });

  it('requires a run ID', () => {
    expect(cli('runs', sub)).toContain('A run ID is required');
  });

  it('rejects a positional and -r together', () => {
    expect(cli('runs', sub, '01RUN', '-r', '01OTHER')).toContain('not both');
  });
});

describe('monid runs get / list: Outcome', () => {
  let reply: unknown = {};
  const server = Bun.serve({ port: 0, fetch: () => Response.json(reply) });
  afterAll(() => server.stop(true));

  /** Run the CLI with an active key against the server above. */
  async function runs(body: unknown, ...args: string[]): Promise<{ code: number; out: string }> {
    reply = body;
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
    const proc = Bun.spawn([process.execPath, ENTRY, 'runs', ...args], {
      env: { ...process.env, XDG_CONFIG_HOME: home, MONID_API_BASE_URL: `http://localhost:${server.port}` },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = await new Response(proc.stdout).text();
    return { code: await proc.exited, out };
  }

  const item = (runId: string, status: string, providerResponse: unknown, outcome?: string) => ({
    runId,
    caller: 'caller',
    provider: 'contactout',
    endpoint: '/v1/email/verify',
    status,
    ...(outcome ? { outcome } : {}),
    providerResponse,
    createdAt: '2026-10-15T05:25:47.649Z',
  });

  it.each([
    ['COMPLETED', { httpStatus: 200 }, 'SUCCEEDED'],
    ['COMPLETED', { httpStatus: 503 }, 'FAILED'],
    ['STOPPED', {}, 'FAILED'],
    ['RUNNING', undefined, 'PENDING'],
  ])('get shows the outcome of a %s run (%j) as %s, and exits 0', async (status, providerResponse, outcome) => {
    const { code, out } = await runs(item('01RUN', status, providerResponse), 'get', '01RUN');
    expect(out).toMatch(new RegExp(`Status: +${status}\\n +Outcome: +${outcome}\\n`));
    expect(code).toBe(0);
  });

  it("get prefers the API's own outcome", async () => {
    const { out } = await runs(item('01RUN', 'COMPLETED', { httpStatus: 200 }, 'FAILED'), 'get', '01RUN');
    expect(out).toContain('Outcome:  FAILED');
  });

  it('list has an Outcome column after Status', async () => {
    const { code, out } = await runs(
      {
        items: [
          item('01OK', 'COMPLETED', { httpStatus: 200 }),
          item('01BAD', 'COMPLETED', { httpStatus: 503 }),
          item('01API', 'COMPLETED', { httpStatus: 200 }, 'FAILED'),
          item('01GO', 'RUNNING', undefined),
        ],
        cursor: null,
      },
      'list',
    );
    const line = (start: string) => out.split('\n').find((l) => l.startsWith(start)) ?? '';
    expect(line('Run ID')).toMatch(/Status +Outcome +Response/);
    expect(line('01OK')).toMatch(/COMPLETED +SUCCEEDED +200/);
    expect(line('01BAD')).toMatch(/COMPLETED +FAILED +503/);
    expect(line('01API')).toMatch(/COMPLETED +FAILED +200/);
    expect(line('01GO')).toMatch(/RUNNING +PENDING +-/);
    expect(code).toBe(0);
  });
});

// `runs get -w N` waits on the server (`Prefer: wait=<seconds left>`) instead
// of polling, and asks again with the time left while the run is going.
describe('monid runs get -w: the server-side wait', () => {
  const run = (status: string) => ({
    runId: '01WAIT',
    provider: 'tinyfish',
    endpoint: '/free/search',
    status,
    ...(status === 'COMPLETED' ? { providerResponse: { httpStatus: 200 }, output: { ok: true } } : {}),
    createdAt: '2026-12-30T00:00:00.000Z',
  });
  let seen: { prefer: string | null; at: number }[] = [];
  let handle: (req: Request) => Response | Promise<Response> = () => Response.json(run('COMPLETED'));
  const fake = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch: (req) => {
      seen.push({ prefer: req.headers.get('prefer'), at: Date.now() });
      return handle(req);
    },
  });
  afterAll(() => fake.stop(true));

  async function get(...args: string[]): Promise<{ code: number; out: string; ms: number }> {
    seen = [];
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
    const started = Date.now();
    const proc = Bun.spawn([process.execPath, ENTRY, 'runs', 'get', '01WAIT', ...args], {
      env: { ...process.env, XDG_CONFIG_HOME: home, MONID_API_BASE_URL: `http://localhost:${fake.port}` },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const out = await new Response(proc.stdout).text();
    return { code: await proc.exited, out, ms: Date.now() - started };
  }

  it('-w 30 sends Prefer: wait=30 and makes one request when the run is finished', async () => {
    handle = () => Response.json(run('COMPLETED'), { headers: { 'Preference-Applied': 'wait=30' } });
    const { code, out } = await get('-w', '30', '-j');
    expect(seen.map((s) => s.prefer)).toEqual(['wait=30']);
    expect(JSON.parse(out).status).toBe('COMPLETED');
    expect(code).toBe(0);
  });

  it('-w 200 asks for all 200 s: the server clamps it, not the CLI', async () => {
    handle = () => Response.json(run('COMPLETED'), { headers: { 'Preference-Applied': 'wait=90' } });
    await get('-w', '200', '-j');
    expect(seen.map((s) => s.prefer)).toEqual(['wait=200']);
  });

  it('a GET without -w sends no Prefer', async () => {
    handle = () => Response.json(run('RUNNING'));
    await get('-j');
    expect(seen.map((s) => s.prefer)).toEqual([null]);
  });

  it('a clamped wait that ends with the run going asks again with the time left, then stops at the deadline: pending, exit 0', async () => {
    // A server whose cap is 1 s: it holds each request min(asked, 1) s and
    // answers RUNNING. Scaled down from "-w 200, cap 90" to keep the test short.
    handle = async (req) => {
      const asked = Number(/wait=(\d+)/.exec(req.headers.get('prefer') ?? '')?.[1] ?? 0);
      const applied = Math.min(asked, 1);
      await Bun.sleep(applied * 1000);
      return Response.json(run('RUNNING'), { headers: { 'Preference-Applied': `wait=${applied}` } });
    };
    const { code, out, ms } = await get('-w', '3', '-j');
    const prefers = seen.map((s) => s.prefer);
    expect(prefers.slice(0, 3)).toEqual(['wait=3', 'wait=2', 'wait=1']);
    // Back to back after a real server wait: no extra polls in between.
    expect(seen.length).toBeLessThanOrEqual(4);
    const doc = JSON.parse(out);
    expect(doc.pending).toBe(true);
    expect(doc.status).toBe('RUNNING');
    expect(doc.waitedSec).toBe(3);
    expect(ms).toBeLessThan(6000);
    expect(code).toBe(0);
  });

  it('a server that ignores Prefer (no Preference-Applied) still works by polling', async () => {
    let n = 0;
    handle = () => Response.json(run(++n >= 2 ? 'COMPLETED' : 'RUNNING'));
    const { code, out } = await get('-w', '20', '-j');
    expect(seen.length).toBe(2);
    // The plain 1 s backoff between polls, as before.
    expect(seen[1].at - seen[0].at).toBeGreaterThanOrEqual(900);
    expect(JSON.parse(out).status).toBe('COMPLETED');
    expect(code).toBe(0);
  });
});
