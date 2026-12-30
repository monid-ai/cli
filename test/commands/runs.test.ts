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
