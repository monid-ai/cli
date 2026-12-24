import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dir, '../..');

// `skill get` finds the skill next to the running bundle, so it is tested on
// a real build run by node, the way an installed `monid` runs.
let pkg: string;
let shipped: Buffer;
let home: string;

beforeAll(() => {
  pkg = mkdtempSync(join(tmpdir(), 'monid-skill-pkg-'));
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@monid-ai/cli', version: '9.8.7', type: 'module' }));
  for (const dir of ['src', 'skill-src', 'node_modules']) {
    symlinkSync(join(repo, dir), join(pkg, dir));
  }
  const build = Bun.spawnSync([process.execPath, join(repo, 'scripts/build.ts')], { cwd: pkg });
  expect(build.exitCode).toBe(0);
  shipped = readFileSync(join(pkg, 'dist/skills/monid/SKILL.md'));
});

afterAll(() => {
  rmSync(pkg, { recursive: true, force: true });
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'monid-skill-home-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

/** Run the built CLI with node, with HOME and the config dir in `home` so stray writes would show up there. */
function monid(...args: string[]) {
  const r = Bun.spawnSync(['node', join(pkg, 'dist/index.js'), ...args], {
    cwd: home,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, '.config') },
  });
  return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr.toString() };
}

/** Every file under `dir`, relative, so a test can check nothing else was written. */
function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => !e.isDirectory())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1))
    .sort();
}

describe('monid skill get', () => {
  it('prints the shipped skill byte for byte', () => {
    const r = monid('skill', 'get');

    expect(r.stderr).toBe('');
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toEqual(shipped);
    expect(filesUnder(home)).toEqual([]);
  });

  it('with -o writes the shipped skill byte for byte, and nothing else', () => {
    const out = join(home, 'skills', 'monid', 'SKILL.md');
    mkdirSync(join(home, 'skills', 'monid'), { recursive: true });
    writeFileSync(out, 'an older skill\n');

    const r = monid('skill', 'get', '-o', out);

    expect(r.stderr).toBe('');
    expect(r.exitCode).toBe(0);
    expect(readFileSync(out)).toEqual(shipped);
    expect(filesUnder(home)).toEqual([join('skills', 'monid', 'SKILL.md')]);
  });

  it('creates missing parent directories', () => {
    const r = monid('skill', 'get', '-o', join(home, 'agent', 'skills', 'monid', 'SKILL.md'));

    expect(r.stderr).toBe('');
    expect(r.exitCode).toBe(0);
    expect(readFileSync(join(home, 'agent', 'skills', 'monid', 'SKILL.md'))).toEqual(shipped);
    expect(filesUnder(home)).toEqual([join('agent', 'skills', 'monid', 'SKILL.md')]);
  });

  it('writes through a monid folder that is a symlink', () => {
    // The agent's monid folder links to a shared copy; `cp -R` into it fails.
    mkdirSync(join(home, 'shared', 'monid'), { recursive: true });
    writeFileSync(join(home, 'shared', 'monid', 'SKILL.md'), 'an older skill\n');
    mkdirSync(join(home, 'skills'));
    symlinkSync(join(home, 'shared', 'monid'), join(home, 'skills', 'monid'));

    const r = monid('skill', 'get', '-o', join(home, 'skills', 'monid', 'SKILL.md'));

    expect(r.stderr).toBe('');
    expect(r.exitCode).toBe(0);
    expect(lstatSync(join(home, 'skills', 'monid')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(home, 'shared', 'monid', 'SKILL.md'))).toEqual(shipped);
  });

  it('exits 1 and names the path when the file cannot be written', () => {
    // -o names a directory: the write itself fails.
    const dir = join(home, 'monid');
    mkdirSync(dir);
    const r = monid('skill', 'get', '-o', dir);

    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain(`Couldn't write the skill to ${dir} (`);
    expect(statSync(dir).isDirectory()).toBe(true);
  });

  it('exits 1 and names the path when a parent cannot be created', () => {
    // A file where a parent directory should be: creating the parent fails.
    writeFileSync(join(home, 'skills'), 'not a directory\n');
    const out = join(home, 'skills', 'monid', 'SKILL.md');
    const r = monid('skill', 'get', '-o', out);

    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain(`Couldn't write the skill to ${out} (`);
    expect(readFileSync(join(home, 'skills'), 'utf-8')).toBe('not a directory\n');
  });

  it('run from source, says the skill ships only in the built package', () => {
    const out = join(home, 'monid', 'SKILL.md');
    const r = Bun.spawnSync([process.execPath, join(repo, 'src/index.ts'), 'skill', 'get', '-o', out], { cwd: home });

    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain('It ships only in the built package; from a source checkout, run "bun run build"');
    expect(filesUnder(home)).toEqual([]);
  });
});

describe('monid skill', () => {
  /** Help output with colors stripped. */
  function help(...args: string[]): { exitCode: number; text: string } {
    const r = monid(...args);
    return { exitCode: r.exitCode, text: r.stdout.toString().replace(/\x1b\[[0-9;]*m/g, '') };
  }

  it('without a subcommand points at `monid skill get` and shows how to save the skill', () => {
    const r = help('skill');

    expect(r.exitCode).toBe(0);
    expect(r.text).toContain('run "monid skill get"');
    expect(r.text).toContain('monid skill get -o <skills dir>/monid/SKILL.md');
  });

  it('is listed in `monid --help` with `monid skill get`', () => {
    const r = help('--help');

    expect(r.exitCode).toBe(0);
    expect(r.text).toMatch(/skill\s+- Get the Monid skill that ships with this CLI: run "monid skill get"\./);
  });
});
