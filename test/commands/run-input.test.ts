import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));

// Every POST /v1/run body the CLI sent.
const requests: unknown[] = [];
const server = Bun.serve({
  port: 0,
  fetch: async (req) => {
    requests.push(await req.json());
    return Response.json({ runId: 'run_1', status: 'RUNNING' }, { status: 202 });
  },
});
const dir = mkdtempSync(join(tmpdir(), 'monid-run-input-'));
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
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

async function run(...extra: string[]): Promise<{ code: number; out: string; err: string }> {
  requests.length = 0;
  const proc = Bun.spawn([process.execPath, ENTRY, 'run', '-p', 'prov', '-e', '/users/{id}/posts', '-j', ...extra], {
    env: { ...process.env, XDG_CONFIG_HOME: configHome(), MONID_API_BASE_URL: `http://localhost:${server.port}` },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code: await proc.exited, out, err };
}

const bom = (s: string) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(s)]);
function file(name: string, bytes: Buffer | string): string {
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return path;
}

describe('monid run JSON input (Windows-safe forms)', () => {
  it('reads --query-file and --path-file, BOM included, and sends them', async () => {
    const r = await run(
      '--query-file', file('q.json', bom('{"limit": 10, "q": "a b"}\r\n')),
      '--path-file', file('p.json', '{"id": "12345"}'),
      '-f', file('b.json', bom('{"name": "café ☕"}')),
    );
    expect(r.code).toBe(0);
    expect(requests).toEqual([{
      provider: 'prov',
      endpoint: '/users/{id}/posts',
      input: { body: { name: 'café ☕' }, queryParams: { limit: 10, q: 'a b' }, pathParams: { id: '12345' } },
    }]);
  });

  it('rejects --query together with --query-file', async () => {
    const r = await run('--query', '{"a":1}', '--query-file', file('q2.json', '{"a":2}'));
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('conflicts');
    expect(requests).toHaveLength(0);
  });

  it('says the shell stripped the quotes when --query arrives without them', async () => {
    const r = await run('--query', '{limit: 10}');
    expect(r.code).toBe(1);
    expect(r.out + r.err).toContain('Invalid JSON for --query');
    expect(r.out + r.err).toContain('no double quotes');
    expect(r.out + r.err).toContain('--query-file');
    expect(requests).toHaveLength(0);
  });

  it('explains "No arguments allowed" when stripped JSON was split at spaces', async () => {
    const r = await run('-i', '{q:', 'ai', 'news}');
    expect(r.code).not.toBe(0);
    expect(r.err).toContain('No arguments allowed');
    expect(r.err).toContain('removed its double quotes');
    expect(requests).toHaveLength(0);
  });

  it('names a raw carriage return inside a -i string value', async () => {
    const r = await run('-i', '{"pageId": "123\r"}');
    expect(r.code).toBe(1);
    expect(r.out + r.err).toContain('carriage return');
  });
});
