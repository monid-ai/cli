import { describe, it, expect } from 'bun:test';
import { fileURLToPath } from 'node:url';
import chalk from 'chalk';
import { getColorEnabled, setColorEnabled } from '@jsr/std__fmt/colors';
import { applyNoColor, colorDisabled } from '../../src/output/no-color.js';

const ANSI = /\x1b\[/;
// fileURLToPath, not .pathname: a checkout path with spaces must not stay %20.
const entry = fileURLToPath(new URL('../../src/index.ts', import.meta.url));

async function monid(args: string[], env: Record<string, string>): Promise<string> {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== 'NO_COLOR' && k !== 'NODE_DISABLE_COLORS') base[k] = v;
  }
  const proc = Bun.spawn([process.execPath, 'run', entry, ...args], {
    env: { ...base, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  // A crashed CLI prints nothing, which would pass every "no ANSI" check.
  if (code !== 0) throw new Error(`monid ${args.join(' ')} exited ${code}: ${err}`);
  if (!out.trim()) throw new Error(`monid ${args.join(' ')} printed nothing`);
  return out;
}

describe('colorDisabled', () => {
  it('is true for a non-empty NO_COLOR', () => {
    expect(colorDisabled({ NO_COLOR: '1' })).toBe(true);
    expect(colorDisabled({ NO_COLOR: 'true' })).toBe(true);
  });
  it('is false when unset or empty (per no-color.org)', () => {
    expect(colorDisabled({})).toBe(false);
    expect(colorDisabled({ NO_COLOR: '' })).toBe(false);
  });
});

describe('applyNoColor', () => {
  it('turns chalk off when NO_COLOR is set', () => {
    const before = chalk.level;
    const fmtBefore = getColorEnabled();
    chalk.level = 1;
    try {
      expect(applyNoColor({})).toBe(false);
      expect(chalk.red('x')).toContain('\x1b[');
      expect(applyNoColor({ NO_COLOR: '1' })).toBe(true);
      expect(chalk.red('x')).toBe('x');
    } finally {
      // Both are process-wide; don't leak "color off" into later tests.
      chalk.level = before;
      setColorEnabled(fmtBefore);
    }
  });
});

describe('NO_COLOR in the real CLI', () => {
  it('--help has no ANSI escapes', async () => {
    expect(await monid(['--help'], { NO_COLOR: '1' })).not.toMatch(ANSI);
  });
  it('--version has no ANSI escapes', async () => {
    expect(await monid(['--version'], { NO_COLOR: '1' })).not.toMatch(ANSI);
  });
  it('a subcommand --help has no ANSI escapes', async () => {
    expect(await monid(['run', '--help'], { NO_COLOR: '1' })).not.toMatch(ANSI);
  });
  it('still colors help without NO_COLOR', async () => {
    expect(await monid(['--help'], {})).toMatch(ANSI);
  });
});
