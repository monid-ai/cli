import { afterEach, beforeEach, describe, expect, it, mock, spyOn, type Mock } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from '@cliffy/command';
import { spendCommand } from '../../src/commands/spend.js';
import { stopSpinner } from '../../src/output/spinner.js';

const cli = new Command().name('monid').throwErrors().command('spend', spendCommand);
const savedConfigHome = process.env.XDG_CONFIG_HOME;
const savedTTY = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
const realFetch = globalThis.fetch;
let dir: string;
let configDir: string;
let logs: Mock<typeof console.log>;
let errors: Mock<typeof console.error>;
let stderrWrites: Mock<typeof process.stderr.write>;
let requests: string[];
let replyStatus: number;
let replyBody: unknown;

// Shape of a real GET /v1/usage?range=7d response, trimmed.
const usage = {
  range: '7d',
  grain: 'day',
  from: '2026-12-03T00:00:00.000Z',
  to: '2026-12-09T21:03:22.000Z',
  buckets: ['2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09'],
  currency: 'USD',
  top: '10',
  totals: { runs: 3965, cost: 7.36 },
  series: { runs: [760, 745, 767, 745, 749, 120, 79], cost: [1.5, 1.4, 1.4, 1.4, 1.4, 0.16, 0.1] },
  providerCount: 3,
  endpointCount: 12,
  providers: [
    { provider: 'context.dev', providerName: 'Context.dev', runs: 3448, cost: 6.89 },
    { provider: 'tikhub', providerName: 'TikHub', runs: 457, cost: 0.37 },
    { provider: 'apify', runs: 60, cost: 0.0012 },
  ],
  endpoints: [
    { provider: 'context.dev', providerName: 'Context.dev', endpoint: '/web/scrape/html', runs: 3448, cost: 6.89 },
  ],
};

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

/** Run the CLI and return stdout without ANSI colors. */
async function monid(args: string[]): Promise<string> {
  logs.mockClear();
  errors.mockClear();
  stderrWrites.mockClear();
  process.exitCode = 0;
  await cli.parse(args);
  return stripAnsi(logs.mock.calls.map((a) => a.join(' ')).join('\n'));
}

function stderrText(): string {
  return stripAnsi(errors.mock.calls.map((a) => a.join(' ')).join('\n'));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'monid-command-spend-'));
  process.env.XDG_CONFIG_HOME = dir;
  configDir = join(dir, 'monid');
  mkdirSync(configDir);
  // A fresh check keeps the CLI off npm.
  writeFileSync(join(configDir, 'config.yaml'), `active_key: test\nlast_update_check: "${new Date().toISOString()}"\n`);
  writeFileSync(
    join(configDir, 'credentials.yaml'),
    'keys:\n  test:\n    key: test-key\n    prefix: test\n    added_at: "2026-10-26T00:00:00.000Z"\n',
  );
  logs = spyOn(console, 'log').mockImplementation(() => {});
  errors = spyOn(console, 'error').mockImplementation(() => {});
  stderrWrites = spyOn(process.stderr, 'write').mockImplementation(() => true);
  spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`Unexpected process.exit(${code})`);
  });
  requests = [];
  replyStatus = 200;
  replyBody = usage;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(url.pathname + url.search);
    return new Response(JSON.stringify(replyBody), {
      status: replyStatus,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
});

afterEach(() => {
  stopSpinner();
  process.exitCode = 0;
  mock.restore();
  globalThis.fetch = realFetch;
  if (savedTTY) Object.defineProperty(process.stderr, 'isTTY', savedTTY);
  else delete (process.stderr as { isTTY?: boolean }).isTTY;
  if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedConfigHome;
  rmSync(dir, { recursive: true, force: true });
});

describe('monid spend', () => {
  it('asks GET /v1/usage and leaves the defaults to the API', async () => {
    await monid(['spend']);
    expect(requests).toEqual(['/v1/usage']);
    expect(process.exitCode).toBe(0);
  });

  it('prints the totals and both tables', async () => {
    const out = await monid(['spend']);
    expect(out).toContain('$7.36 USD across 3,965 run(s), 2026-12-03 to 2026-12-09 (7d)');
    expect(out).toMatch(/Context\.dev\s+3,448\s+\$6\.89\s+94%/);
    expect(out).toMatch(/context\.dev \/web\/scrape\/html\s+3,448\s+\$6\.89\s+94%/);
    expect(out).toContain('11 more; use --top 50 or --top all');
  });

  it('shows sub-cent totals, sub-cent rows and sub-percent shares without rounding to zero', async () => {
    expect(await monid(['spend'])).toMatch(/apify\s+60\s+\$0\.0012\s+<1%/);

    replyBody = {
      ...usage,
      totals: { runs: 60, cost: 0.0012 },
      providerCount: 1,
      endpointCount: 1,
      providers: [{ provider: 'apify', runs: 60, cost: 0.0012 }],
      endpoints: [{ provider: 'apify', endpoint: '/actor', runs: 60, cost: 0.0012 }],
    };
    const out = await monid(['spend']);
    expect(out).toContain('$0.0012 USD across 60 run(s)');
    expect(out).toMatch(/apify\s+60\s+\$0\.0012\s+100%/);
  });

  it('shows "-" for share when every run in the range was free', async () => {
    replyBody = {
      ...usage,
      totals: { runs: 5, cost: 0 },
      providerCount: 1,
      endpointCount: 1,
      providers: [{ provider: 'apify', runs: 5, cost: 0 }],
      endpoints: [{ provider: 'apify', endpoint: '/free', runs: 5, cost: 0 }],
    };
    const out = await monid(['spend']);
    expect(out).toContain('$0.00 USD across 5 run(s)');
    expect(out).toMatch(/apify\s+5\s+\$0\.00\s+-/);
  });

  it('says so when the range has no runs', async () => {
    replyBody = { ...usage, totals: { runs: 0, cost: 0 }, providerCount: 0, endpointCount: 0, providers: [], endpoints: [] };
    const out = await monid(['spend']);
    expect(out).toContain('No runs in this range.');
    expect(out).not.toContain('Provider');
    expect(out).not.toContain('Endpoint');
  });

  it('suggests only --top all when already showing top 50', async () => {
    replyBody = { ...usage, top: '50', endpointCount: 62 };
    const out = await monid(['spend', '-t', '50']);
    expect(out).toContain('61 more; use --top all');
    expect(out).not.toContain('--top 50');
  });

  it('passes -r and -t through only when given, and -j prints the response as sent', async () => {
    const out = await monid(['spend', '-r', 'month', '-t', 'all', '-j']);
    expect(requests).toEqual(['/v1/usage?range=month&top=all']);
    expect(JSON.parse(out)).toEqual(usage);

    requests = [];
    await monid(['spend', '-r', '30d']);
    await monid(['spend', '-t', '50']);
    expect(requests).toEqual(['/v1/usage?range=30d', '/v1/usage?top=50']);
  });

  it('attaches an update notice in --json mode when a newer version is cached', async () => {
    writeFileSync(
      join(configDir, 'config.yaml'),
      `active_key: test\nlast_update_check: "${new Date().toISOString()}"\nlatest_version: "99.0.0"\n`,
    );
    const out = JSON.parse(await monid(['spend', '-j']));
    const { notes, ...rest } = out;
    expect(rest).toEqual(usage);
    expect(notes).toEqual([expect.stringContaining('99.0.0')]);
  });

  it('writes nothing to stderr on success when stderr is not a terminal', async () => {
    Object.defineProperty(process.stderr, 'isTTY', { value: false, configurable: true });
    const out = await monid(['spend']);
    expect(out).toContain('$7.36 USD across 3,965 run(s)');
    expect(stderrWrites).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  it('surfaces a server 400 error in human and JSON modes', async () => {
    replyStatus = 400;
    replyBody = {
      code: 400,
      message: 'range: Invalid option: expected one of "7d"|"30d"|"12m"|"week"|"month"|"year"',
      errorCode: 'INVALID_INPUT',
    };

    const human = await monid(['spend', '-r', '90d']);
    expect(human).toBe('');
    expect(stderrText()).toContain('Invalid input: range: Invalid option');
    expect(process.exitCode).toBe(1);

    const json = JSON.parse(await monid(['spend', '-r', '90d', '-j']));
    expect(json).toEqual({
      error: {
        code: 'INVALID_INPUT',
        message: 'Invalid input: range: Invalid option: expected one of "7d"|"30d"|"12m"|"week"|"month"|"year"',
      },
    });
    expect(process.exitCode).toBe(1);
  });

  it('exits 1 with AUTH_FAILED when no API key is configured', async () => {
    writeFileSync(join(configDir, 'credentials.yaml'), 'keys: {}\n');
    const out = await monid(['spend']);
    expect(out).toBe('');
    expect(requests).toEqual([]);
    expect(stderrText()).toContain('No active API key');
    expect(process.exitCode).toBe(1);
  });
});
