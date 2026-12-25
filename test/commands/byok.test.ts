import { describe, it, expect, afterAll } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// `monid discover` and `monid inspect` against an API that answers with
// the fixtures: a workspace that runs Exa /search on its own credentials.

const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), 'utf-8'));

const DISCOVER = fixture('discover-byok.json');
const INSPECT = fixture('inspect-byok.json');

const server = Bun.serve({
  port: 0,
  fetch: (req) => {
    const path = new URL(req.url).pathname;
    if (path === '/v1/discover') return Response.json(DISCOVER);
    if (path === '/v1/inspect') return Response.json(INSPECT);
    return Response.json({ code: 404, message: 'not found' }, { status: 404 });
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

async function monid(...args: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], {
    env: {
      ...process.env,
      XDG_CONFIG_HOME: configHome(),
      MONID_API_BASE_URL: `http://localhost:${server.port}`,
      NO_COLOR: '1',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const out = await new Response(proc.stdout).text();
  return { code: await proc.exited, out };
}

describe('monid discover on a BYOK workspace', () => {
  it('-j prints the API answer as sent: byok and the page hint included', async () => {
    const { code, out } = await monid('discover', '-q', 'web search', '-j');
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual(DISCOVER);
  });

  it('the table marks the row and prints the hint', async () => {
    const { code, out } = await monid('discover', '-q', 'web search');
    expect(code).toBe(0);
    expect(out).toContain('BYOK: vendor bills');
    expect(out).toContain('fallback on: varies');
    expect(out).toContain('your own credentials: Results with byok run on your workspace');
  });
});

describe('monid inspect on a BYOK workspace', () => {
  it('-j prints the API answer as sent: byok and the note first', async () => {
    const { code, out } = await monid('inspect', '-p', 'exa', '-e', '/search', '-j');
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual(INSPECT);
  });

  it('Pricing points to Notes before the price card, and Notes says who bills a call', async () => {
    const { code, out } = await monid('inspect', '-p', 'exa', '-e', '/search');
    expect(code).toBe(0);
    const mark = out.indexOf('BYOK, see the Notes section');
    expect(mark).toBeGreaterThan(out.indexOf('Pricing'));
    expect(mark).toBeLessThan(out.indexOf('Type:'));
    expect(out).toContain("- This endpoint runs on your workspace's own credentials: Monid charges nothing for a call on them, and the vendor bills your account.");
  });
});
