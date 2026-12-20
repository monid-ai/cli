import { describe, it, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));

/** Run the CLI against an empty config dir: once the options are accepted it
 *  stops at "No active API key", before any request is sent. */
function cli(...args: string[]): string {
  const env: Record<string, string | undefined> = {
    ...process.env,
    XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), 'monid-test-')),
    NO_COLOR: '1',
  };
  delete env.MONID_SESSION_ID;
  const res = spawnSync(process.execPath, [ENTRY, ...args], { env, encoding: 'utf-8' });
  return res.stderr + res.stdout;
}

describe('--session-id', () => {
  it('is accepted by discover (after the subcommand)', () => {
    const out = cli('discover', '-q', 'twitter posts', '--session-id', 'l4FIOxqM');
    expect(out).not.toContain('Unknown option');
    expect(out).toContain('No active API key');
  });

  it('is accepted before the subcommand too', () => {
    expect(cli('--session-id', 'l4FIOxqM', 'discover', '-q', 'x')).toContain('No active API key');
  });

  it.each([
    ['inspect', '-p', 'apify', '-e', '/a/b'],
    ['run', '-p', 'apify', '-e', '/a/b', '-i', '{}'],
    ['runs', 'get', '01RUN'],
    ['balance'],
  ])('is accepted by %s', (...args) => {
    expect(cli(...args, '--session-id', 'l4FIOxqM')).toContain('No active API key');
  });

  it('rejects a blank value', () => {
    expect(cli('discover', '-q', 'x', '--session-id', '  ')).toContain('--session-id must not be empty');
  });

  it('is documented in discover --help and in generate_session_id --help', () => {
    expect(cli('discover', '--help')).toContain('--session-id');
    const gen = cli('generate_session_id', '--help');
    expect(gen).toContain('--session-id <id>');
    expect(gen).toContain('MONID_SESSION_ID');
  });
});
