import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const repo = resolve(import.meta.dir, '../..');
const template = readFileSync(join(repo, 'skill-src/monid/SKILL.md'), 'utf-8');
// What src/ reports as VERSION when it runs unbuilt.
const VERSION: string = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf-8')).version;
// The skill monid.ai served as 0.0.10 (git 8bf42fc), byte for byte the
// copy still sitting in a real ~/.codex/skills/monid.
const OLD_SKILL = readFileSync(join(import.meta.dir, '../fixtures/skill-0.0.10.md'), 'utf-8');
// Someone else's skill that happens to be called monid: a monid CLI, but
// no managed-by and never @monid-ai/cli.
const FOREIGN_SKILL =
  '---\nname: monid\ndescription: Notes for our internal monid deploy tool.\n---\n\nRun `monid deploy` from the ops repo.\n';

let root: string;
let home: string;
const agents = () => join(home, '.agents/skills/monid');
const claude = () => join(home, '.claude/skills/monid');
const codex = () => join(home, '.codex/skills/monid');

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'monid-skill-')));
  home = join(root, 'home');
  mkdirSync(home);
});

afterEach(() => {
  chmodSync(home, 0o700);
  if (existsSync(join(home, '.agents'))) chmodSync(join(home, '.agents'), 0o700);
  rmSync(root, { recursive: true, force: true });
});

/**
 * Lay out a CLI the way a package manager does under `dir`
 * (`<prefix>/lib` for `npm install -g`, `_npx/<hash>` for npx). Its entry
 * runs this checkout's source, so `process.argv[1]` is inside the package.
 */
function installCli(dir: string, version = VERSION): { entry: string; skill: string } {
  const pkg = join(root, dir, 'node_modules/@monid-ai/cli');
  const skill = join(pkg, 'dist/skills/monid');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@monid-ai/cli', version }));
  writeFileSync(join(pkg, 'dist/index.js'), `await import(${JSON.stringify(join(repo, 'src/index.ts'))});\n`);
  writeFileSync(join(skill, 'SKILL.md'), stamped(version));
  return { entry: join(pkg, 'dist/index.js'), skill };
}

function stamped(version: string): string {
  return template.replace('  version: "0.0.0"', `  version: "${version}"`);
}

/** Run the CLI at `entry` with the temp HOME and none of this shell's environment. */
function monid(entry: string, args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync([process.execPath, entry, ...args], {
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      // Setup's telemetry fails at once instead of reaching the real API.
      MONID_API_BASE_URL: 'http://127.0.0.1:9',
      NO_COLOR: '1',
      ...env,
    },
  });
  return { code: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

function putSkill(path: string, text: string): void {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'SKILL.md'), text);
}

function isLink(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

/** The realpath `path` leads to, or null when it is missing or a broken link. */
function resolved(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

describe('monid setup', () => {
  it('in a fresh HOME links ~/.agents/skills and creates nothing for Claude or Codex', () => {
    const cli = installCli('a/lib');

    const out = monid(cli.entry, ['setup']);

    expect(out.code).toBe(0);
    expect(isLink(agents())).toBe(true);
    expect(resolved(agents())).toBe(cli.skill);
    expect(existsSync(join(home, '.claude'))).toBe(false);
    expect(existsSync(join(home, '.codex'))).toBe(false);
    expect(out.stdout).toContain(`Monid skill linked: ${agents()}`);
    expect(out.stdout).toContain('Start a new session of your agent');
  });

  it('creates Claude Code\'s skills directory when the client is Claude', () => {
    const cli = installCli('a/lib');

    const out = monid(cli.entry, ['setup', '--client', 'Claude Code']);

    expect(out.code).toBe(0);
    expect(resolved(claude())).toBe(cli.skill);
  });

  it('with only ~/.claude links both directories to one realpath', () => {
    const cli = installCli('a/lib');
    mkdirSync(join(home, '.claude'));

    expect(monid(cli.entry, ['setup']).code).toBe(0);

    expect(isLink(claude())).toBe(true);
    expect(resolved(claude())).toBe(cli.skill);
    expect(resolved(agents())).toBe(cli.skill);
  });

  it('writes under CLAUDE_CONFIG_DIR instead of ~/.claude when it is set', () => {
    const cli = installCli('a/lib');
    const profile = join(root, 'claude-profile');
    mkdirSync(profile);

    expect(monid(cli.entry, ['setup'], { CLAUDE_CONFIG_DIR: profile }).code).toBe(0);

    expect(resolved(join(profile, 'skills/monid'))).toBe(cli.skill);
    expect(existsSync(join(home, '.claude'))).toBe(false);
  });

  it('replaces 0.0.10 copies in ~/.claude and ~/.codex with links and leaves no temp entries', () => {
    const cli = installCli('a/lib');
    putSkill(claude(), OLD_SKILL);
    putSkill(codex(), OLD_SKILL);

    expect(monid(cli.entry, ['setup']).code).toBe(0);

    for (const path of [agents(), claude(), codex()]) {
      expect(isLink(path)).toBe(true);
      expect(resolved(path)).toBe(cli.skill);
      expect(readdirSync(dirname(path))).toEqual(['monid']);
    }
  });

  it('leaves someone else\'s monid skill alone and warns', () => {
    const cli = installCli('a/lib');
    putSkill(claude(), FOREIGN_SKILL);

    const out = monid(cli.entry, ['setup']);

    expect(out.code).toBe(0);
    expect(readFileSync(join(claude(), 'SKILL.md'), 'utf-8')).toBe(FOREIGN_SKILL);
    expect(out.stderr).toContain(`Skipped ${claude()}`);
    expect(resolved(agents())).toBe(cli.skill);
  });

  it('leaves a link to someone else\'s skill alone', () => {
    const cli = installCli('a/lib');
    const mine = join(root, 'my-skills/monid');
    putSkill(mine, FOREIGN_SKILL);
    mkdirSync(dirname(agents()), { recursive: true });
    symlinkSync(mine, agents());

    const out = monid(cli.entry, ['setup']);

    expect(readlinkSync(agents())).toBe(mine);
    expect(out.stderr).toContain(`Skipped ${agents()}`);
  });

  it('keeps a link that already points at this CLI', () => {
    const cli = installCli('a/lib');
    monid(cli.entry, ['setup']);
    const inode = lstatSync(agents()).ino;

    const out = monid(cli.entry, ['setup']);

    expect(out.code).toBe(0);
    expect(lstatSync(agents()).ino).toBe(inode);
    expect(out.stdout).toContain(`Monid skill already linked: ${agents()}`);
  });

  it('follows a ~/.claude link into ~/.agents/skills (the `npx skills` layout) once the copy there is replaced', () => {
    const cli = installCli('a/lib');
    putSkill(agents(), OLD_SKILL);
    mkdirSync(dirname(claude()), { recursive: true });
    symlinkSync('../../.agents/skills/monid', claude());

    const out = monid(cli.entry, ['setup']);

    expect(out.code).toBe(0);
    expect(resolved(agents())).toBe(cli.skill);
    expect(readlinkSync(claude())).toBe('../../.agents/skills/monid');
    expect(resolved(claude())).toBe(cli.skill);
  });

  it('copies instead of linking when it runs from the npx cache, and a global setup links later', () => {
    const npx = installCli('npm-cache/_npx/1a2b3c');
    const global = installCli('a/lib');

    expect(monid(npx.entry, ['setup']).code).toBe(0);
    expect(isLink(agents())).toBe(false);
    expect(readFileSync(join(agents(), 'SKILL.md'), 'utf-8')).toBe(stamped(VERSION));

    // Same version: the self-heal of any other command leaves the copy.
    monid(global.entry, ['--version']);
    expect(isLink(agents())).toBe(false);

    expect(monid(global.entry, ['setup']).code).toBe(0);
    expect(resolved(agents())).toBe(global.skill);
  });

  it('leaves no half-written copy behind when copying fails', () => {
    const npx = installCli('npm-cache/_npx/1a2b3c');
    writeFileSync(join(npx.skill, 'unreadable.md'), '');
    chmodSync(join(npx.skill, 'unreadable.md'), 0o000);

    const out = monid(npx.entry, ['setup']);

    expect(out.code).not.toBe(0);
    expect(readdirSync(dirname(agents()))).toEqual([]);
  });

  it('writes no skill for Hermes and tells how to install its plugin', () => {
    const cli = installCli('a/lib');

    const out = monid(cli.entry, ['setup', '--client', 'hermes']);

    expect(out.code).toBe(0);
    expect(out.stdout).toContain('hermes plugins install monid');
    expect(existsSync(join(home, '.agents'))).toBe(false);
  });

  it('prints the skill file for an agent it does not know', () => {
    const cli = installCli('a/lib');

    const out = monid(cli.entry, ['setup', '--client', 'gemini-cli']);

    expect(out.code).toBe(0);
    expect(out.stdout).toContain(`Skill file: ${join(cli.skill, 'SKILL.md')}`);
    expect(out.stdout).toContain('If your agent does not read these directories, put this file in its skills directory.');
  });

  it('does not print the skill file for an agent it knows', () => {
    const cli = installCli('a/lib');

    const out = monid(cli.entry, ['setup', '--client', 'codex']);

    expect(out.stdout).not.toContain('Skill file:');
  });

  it('exits non-zero and names sandbox or permissions when no directory could be written', () => {
    const cli = installCli('a/lib');
    mkdirSync(join(home, '.agents'));
    chmodSync(join(home, '.agents'), 0o500);

    const out = monid(cli.entry, ['setup']);

    expect(out.code).not.toBe(0);
    expect(out.stderr).toContain(`Could not write ${agents()}`);
    expect(out.stderr).toContain('sandbox or file permissions');
  });
});

describe('self-heal before every command', () => {
  it('re-points links to another CLI, as after switching Node versions', () => {
    const a = installCli('node-20/lib');
    const b = installCli('node-22/lib');
    mkdirSync(join(home, '.claude'));
    putSkill(codex(), OLD_SKILL);
    monid(a.entry, ['setup']);
    expect(resolved(codex())).toBe(a.skill);

    expect(monid(b.entry, ['--version']).code).toBe(0);

    for (const path of [agents(), claude(), codex()]) {
      expect(resolved(path)).toBe(b.skill);
    }
  });

  it('repairs a broken link to a removed CLI but not a broken link of someone else\'s', () => {
    const cli = installCli('a/lib');
    const removed = join(root, 'gone/lib/node_modules/@monid-ai/cli/dist/skills/monid');
    const elsewhere = join(root, 'gone/my-skills/monid');
    mkdirSync(dirname(agents()), { recursive: true });
    mkdirSync(dirname(claude()), { recursive: true });
    symlinkSync(removed, agents());
    symlinkSync(elsewhere, claude());

    const out = monid(cli.entry, ['--version']);

    expect(out.code).toBe(0);
    expect(resolved(agents())).toBe(cli.skill);
    expect(readlinkSync(claude())).toBe(elsewhere);
  });

  it('replaces a CLI copy of another version but keeps one of this version', () => {
    const cli = installCli('a/lib');
    putSkill(agents(), stamped('0.1.0'));
    putSkill(codex(), stamped(VERSION));

    monid(cli.entry, ['--version']);

    expect(resolved(agents())).toBe(cli.skill);
    expect(isLink(codex())).toBe(false);
  });

  it('does not recreate a path the user deleted', () => {
    const a = installCli('a/lib');
    const b = installCli('b/lib');
    mkdirSync(join(home, '.claude'));
    monid(a.entry, ['setup']);
    rmSync(claude());

    monid(b.entry, ['--version']);

    expect(lstatSync(claude(), { throwIfNoEntry: false })).toBeUndefined();
    expect(resolved(agents())).toBe(b.skill);
  });

  it('prints nothing of its own', () => {
    const a = installCli('a/lib');
    const b = installCli('b/lib');
    monid(a.entry, ['setup']);

    const out = monid(b.entry, ['--version']);

    expect(resolved(agents())).toBe(b.skill);
    // --version colors its output even under NO_COLOR.
    expect(out.stdout.replace(/\x1b\[\d+m/g, '').trim()).toBe(`monid ${VERSION}`);
    expect(out.stderr).toBe('');
  });

  it('leaves the installed CLI\'s links alone when run from a source checkout', () => {
    const cli = installCli('a/lib');
    monid(cli.entry, ['setup']);
    const checkout = join(root, 'src/monid-cli');
    putSkill(join(checkout, 'dist/skills/monid'), stamped(VERSION));
    writeFileSync(join(checkout, 'package.json'), JSON.stringify({ name: '@monid-ai/cli', version: VERSION }));
    mkdirSync(join(checkout, 'src'));
    writeFileSync(join(checkout, 'src/index.js'), `await import(${JSON.stringify(join(repo, 'src/index.ts'))});\n`);

    monid(join(checkout, 'src/index.js'), ['--version']);

    expect(resolved(agents())).toBe(cli.skill);
  });
});
