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
// A stand-in for the setup skill monid.ai will serve, which a second agent
// saves when told to set up monid.ai/SKILL.md. It is not written yet; this
// has what the ownership rule reads: the name and the install command.
const SETUP_SKILL =
  '---\nname: monid\ndescription: Set up Monid for this agent.\n---\n\nRun `npm install -g @monid-ai/cli@latest`, then `monid setup --client <agent>`.\n';
// The link `monid setup` makes from ~/.claude/skills and ~/.codex/skills.
const TO_CANONICAL = '../../.agents/skills/monid';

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

function skillText(path: string): string {
  return readFileSync(join(path, 'SKILL.md'), 'utf-8');
}

function isLink(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

/** A real directory, not a link to one. */
function isDir(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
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
  it('in a fresh HOME copies the skill into ~/.agents/skills and creates nothing for Claude or Codex', () => {
    const cli = installCli('a/lib');

    const out = monid(cli.entry, ['setup']);

    expect(out.code).toBe(0);
    expect(isDir(agents())).toBe(true);
    expect(skillText(agents())).toBe(stamped(VERSION));
    expect(existsSync(join(home, '.claude'))).toBe(false);
    expect(existsSync(join(home, '.codex'))).toBe(false);
    expect(out.stdout).toContain(`Monid skill copied: ${agents()}`);
    expect(out.stdout).toContain('Start a new session of your agent');
  });

  it('creates Claude Code\'s skills directory with a relative link to the copy when the client is Claude', () => {
    const cli = installCli('a/lib');

    const out = monid(cli.entry, ['setup', '--client', 'Claude Code']);

    expect(out.code).toBe(0);
    expect(readlinkSync(claude())).toBe(TO_CANONICAL);
    expect(resolved(claude())).toBe(agents());
    expect(out.stdout).toContain(`Monid skill linked: ${claude()}`);
  });

  it('with only ~/.claude links Claude\'s skill to the copy', () => {
    const cli = installCli('a/lib');
    mkdirSync(join(home, '.claude'));

    expect(monid(cli.entry, ['setup']).code).toBe(0);

    expect(isLink(claude())).toBe(true);
    expect(resolved(claude())).toBe(agents());
  });

  it('writes under CLAUDE_CONFIG_DIR instead of ~/.claude when it is set', () => {
    const cli = installCli('a/lib');
    const profile = join(root, 'claude-profile');
    mkdirSync(profile);

    expect(monid(cli.entry, ['setup'], { CLAUDE_CONFIG_DIR: profile }).code).toBe(0);

    expect(resolved(join(profile, 'skills/monid'))).toBe(agents());
    expect(existsSync(join(home, '.claude'))).toBe(false);
  });

  it('makes a working link when CLAUDE_CONFIG_DIR/skills is itself a link to ~/.claude/skills', () => {
    const cli = installCli('a/lib');
    // An Orca profile: deeper than ~/.claude, so a link worked out from this
    // path instead of from ~/.claude/skills climbs to the wrong directory.
    const profile = join(root, 'Library/Application Support/orca/claude-profiles/p1/home');
    mkdirSync(profile, { recursive: true });
    mkdirSync(join(home, '.claude/skills'), { recursive: true });
    symlinkSync(join(home, '.claude/skills'), join(profile, 'skills'));

    expect(monid(cli.entry, ['setup'], { CLAUDE_CONFIG_DIR: profile }).code).toBe(0);

    expect(resolved(join(profile, 'skills/monid'))).toBe(agents());
  });

  it('replaces 0.0.10 copies in ~/.claude and ~/.codex with links to the copy and leaves no temp entries', () => {
    const cli = installCli('a/lib');
    putSkill(claude(), OLD_SKILL);
    putSkill(codex(), OLD_SKILL);

    expect(monid(cli.entry, ['setup']).code).toBe(0);

    expect(isDir(agents())).toBe(true);
    for (const path of [claude(), codex()]) {
      expect(readlinkSync(path)).toBe(TO_CANONICAL);
      expect(resolved(path)).toBe(agents());
    }
    for (const path of [agents(), claude(), codex()]) {
      expect(readdirSync(dirname(path))).toEqual(['monid']);
    }
  });

  it('leaves someone else\'s monid skill alone and warns', () => {
    const cli = installCli('a/lib');
    putSkill(claude(), FOREIGN_SKILL);

    const out = monid(cli.entry, ['setup']);

    expect(out.code).toBe(0);
    expect(skillText(claude())).toBe(FOREIGN_SKILL);
    expect(out.stderr).toContain(`Skipped ${claude()}`);
    expect(skillText(agents())).toBe(stamped(VERSION));
  });

  it('leaves someone else\'s skill in ~/.agents/skills alone and links nothing to it', () => {
    const cli = installCli('a/lib');
    const mine = join(root, 'my-skills/monid');
    putSkill(mine, FOREIGN_SKILL);
    mkdirSync(dirname(agents()), { recursive: true });
    symlinkSync(mine, agents());
    mkdirSync(join(home, '.claude'));

    const out = monid(cli.entry, ['setup']);

    expect(out.code).not.toBe(0);
    expect(readlinkSync(agents())).toBe(mine);
    expect(out.stderr).toContain(`Skipped ${agents()}`);
    expect(existsSync(claude())).toBe(false);
    expect(out.stdout).not.toContain('Skill file:');
  });

  it('leaves a copy and a link that are already current untouched', () => {
    const cli = installCli('a/lib');
    mkdirSync(join(home, '.claude'));
    monid(cli.entry, ['setup']);
    const copyInode = lstatSync(join(agents(), 'SKILL.md')).ino;
    const linkInode = lstatSync(claude()).ino;

    const out = monid(cli.entry, ['setup']);

    expect(out.code).toBe(0);
    expect(lstatSync(join(agents(), 'SKILL.md')).ino).toBe(copyInode);
    expect(lstatSync(claude()).ino).toBe(linkInode);
    expect(out.stdout).toContain(`Monid skill up to date: ${agents()}`);
    expect(out.stdout).toContain(`Monid skill already linked: ${claude()}`);
  });

  it('refreshes an old copy in ~/.agents/skills that a ~/.claude link already leads to (the `npx skills` layout)', () => {
    const cli = installCli('a/lib');
    putSkill(agents(), OLD_SKILL);
    mkdirSync(dirname(claude()), { recursive: true });
    symlinkSync(TO_CANONICAL, claude());

    const out = monid(cli.entry, ['setup']);

    expect(out.code).toBe(0);
    expect(skillText(agents())).toBe(stamped(VERSION));
    expect(readlinkSync(claude())).toBe(TO_CANONICAL);
    expect(out.stdout).toContain(`Monid skill already linked: ${claude()}`);
  });

  it('from the npx cache, installs a skill that outlives the cache', () => {
    const npx = installCli('npm-cache/_npx/1a2b3c');
    mkdirSync(join(home, '.claude'));

    expect(monid(npx.entry, ['setup']).code).toBe(0);
    rmSync(join(root, 'npm-cache'), { recursive: true });

    expect(skillText(claude())).toBe(stamped(VERSION));
  });

  it('leaves no half-written copy behind when copying fails', () => {
    const cli = installCli('a/lib');
    writeFileSync(join(cli.skill, 'unreadable.md'), '');
    chmodSync(join(cli.skill, 'unreadable.md'), 0o000);

    const out = monid(cli.entry, ['setup']);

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

  it('prints the copy\'s skill file for an agent it does not know', () => {
    const cli = installCli('a/lib');

    const out = monid(cli.entry, ['setup', '--client', 'gemini-cli']);

    expect(out.code).toBe(0);
    expect(out.stdout).toContain(`Skill file: ${join(agents(), 'SKILL.md')}`);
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
  it('a write through ~/.claude lands in the copy, not the package, and the next command restores the copy', () => {
    const cli = installCli('a/lib');
    mkdirSync(join(home, '.claude'));
    monid(cli.entry, ['setup']);

    // The old skill's rule: save monid.ai/SKILL.md over the current one.
    writeFileSync(join(claude(), 'SKILL.md'), OLD_SKILL);

    expect(skillText(cli.skill)).toBe(stamped(VERSION));
    expect(skillText(agents())).toBe(OLD_SKILL);

    expect(monid(cli.entry, ['--version']).code).toBe(0);

    expect(skillText(agents())).toBe(stamped(VERSION));
    expect(readlinkSync(claude())).toBe(TO_CANONICAL);
  });

  it('restores the copy after a second agent saves the setup skill over it', () => {
    const cli = installCli('a/lib');
    monid(cli.entry, ['setup']);
    writeFileSync(join(agents(), 'SKILL.md'), SETUP_SKILL);

    expect(monid(cli.entry, ['--version']).code).toBe(0);

    expect(skillText(agents())).toBe(stamped(VERSION));
    expect(skillText(cli.skill)).toBe(stamped(VERSION));
  });

  it('after an upgrade, copies the new skill and the links still lead to the copy', () => {
    const old = installCli('a/lib', '0.2.0');
    const next = installCli('b/lib', '0.2.1');
    mkdirSync(join(home, '.claude'));
    putSkill(codex(), OLD_SKILL);
    monid(old.entry, ['setup']);
    expect(skillText(agents())).toBe(stamped('0.2.0'));

    expect(monid(next.entry, ['--version']).code).toBe(0);

    expect(skillText(agents())).toBe(stamped('0.2.1'));
    for (const path of [claude(), codex()]) {
      expect(readlinkSync(path)).toBe(TO_CANONICAL);
      expect(resolved(path)).toBe(agents());
    }
  });

  it('turns links into a package into a copy and links to it, but leaves someone else\'s broken link', () => {
    const cli = installCli('a/lib');
    const removed = join(root, 'gone/lib/node_modules/@monid-ai/cli/dist/skills/monid');
    const elsewhere = join(root, 'gone/my-skills/monid');
    for (const path of [agents(), claude(), codex()]) mkdirSync(dirname(path), { recursive: true });
    symlinkSync(cli.skill, agents());
    symlinkSync(removed, claude()); // that CLI was uninstalled
    symlinkSync(elsewhere, codex());

    expect(monid(cli.entry, ['--version']).code).toBe(0);

    expect(isDir(agents())).toBe(true);
    expect(skillText(agents())).toBe(stamped(VERSION));
    expect(readlinkSync(claude())).toBe(TO_CANONICAL);
    expect(readlinkSync(codex())).toBe(elsewhere);
  });

  it('does not point a link at a copy the user deleted', () => {
    const cli = installCli('a/lib');
    mkdirSync(dirname(agents()), { recursive: true });
    mkdirSync(dirname(claude()), { recursive: true });
    symlinkSync(cli.skill, claude());

    monid(cli.entry, ['--version']);

    expect(readlinkSync(claude())).toBe(cli.skill);
    expect(existsSync(agents())).toBe(false);
  });

  it('copies again a Monid copy in Claude\'s or Codex\'s directory that differs, and leaves one that matches', () => {
    const cli = installCli('a/lib');
    putSkill(claude(), OLD_SKILL);
    putSkill(codex(), stamped(VERSION));
    const inode = lstatSync(join(codex(), 'SKILL.md')).ino;

    monid(cli.entry, ['--version']);

    expect(isDir(claude())).toBe(true);
    expect(skillText(claude())).toBe(stamped(VERSION));
    expect(lstatSync(join(codex(), 'SKILL.md')).ino).toBe(inode);
    expect(existsSync(join(home, '.agents'))).toBe(false);
  });

  it('does not recreate a path the user deleted', () => {
    const a = installCli('a/lib', '0.2.0');
    const b = installCli('b/lib', '0.2.1');
    mkdirSync(join(home, '.claude'));
    monid(a.entry, ['setup']);
    rmSync(claude());

    monid(b.entry, ['--version']);

    expect(lstatSync(claude(), { throwIfNoEntry: false })).toBeUndefined();
    expect(skillText(agents())).toBe(stamped('0.2.1'));

    rmSync(agents(), { recursive: true });
    monid(a.entry, ['--version']);

    expect(lstatSync(agents(), { throwIfNoEntry: false })).toBeUndefined();
  });

  it('prints nothing of its own', () => {
    const a = installCli('a/lib', '0.2.0');
    const b = installCli('b/lib', '0.2.1');
    monid(a.entry, ['setup']);

    const out = monid(b.entry, ['--version']);

    expect(skillText(agents())).toBe(stamped('0.2.1'));
    // --version colors its output even under NO_COLOR.
    expect(out.stdout.replace(/\x1b\[\d+m/g, '').trim()).toBe(`monid ${VERSION}`);
    expect(out.stderr).toBe('');
  });

  it('leaves the installed CLI\'s skill alone when run from a source checkout', () => {
    const cli = installCli('a/lib');
    monid(cli.entry, ['setup']);
    const checkout = join(root, 'src/monid-cli');
    putSkill(join(checkout, 'dist/skills/monid'), stamped('9.9.9-dev'));
    writeFileSync(join(checkout, 'package.json'), JSON.stringify({ name: '@monid-ai/cli', version: VERSION }));
    mkdirSync(join(checkout, 'src'));
    writeFileSync(join(checkout, 'src/index.js'), `await import(${JSON.stringify(join(repo, 'src/index.ts'))});\n`);

    monid(join(checkout, 'src/index.js'), ['--version']);

    expect(skillText(agents())).toBe(stamped(VERSION));
  });
});
