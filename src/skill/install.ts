import { randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import yaml from 'yaml';
import { VERSION } from '../config/constants.js';

/**
 * Every link this CLI makes points at a path ending here: npm, pnpm and bun
 * global installs all lay the package out under `@monid-ai/cli`. A later run
 * tells its own links from anyone else's by this suffix.
 */
const PACKAGE_SKILL_SUFFIX = '/@monid-ai/cli/dist/skills/monid';

export interface InstallReport {
  /** The bundled SKILL.md that every installed path now serves. */
  skillFile: string;
  installed: { path: string; how: 'linked' | 'copied' | 'already linked' }[];
  /** Paths holding a skill this CLI did not install. */
  skipped: string[];
  failed: { path: string; error: string }[];
}

/** What a skill path holds now. `current`: a link to this CLI; `our-link`: to another Monid CLI. */
type Existing =
  | { kind: 'missing' }
  | { kind: 'current' }
  | { kind: 'our-link' }
  | { kind: 'our-copy'; version?: string }
  | { kind: 'foreign' };

/**
 * Point the user's agents at the skill bundled with this CLI.
 *
 * - `~/.agents/skills/monid`: always.
 * - Claude Code's user skills: when its config directory exists or the
 *   client is Claude.
 * - `~/.codex/skills/monid`: only when a Monid skill is already there. Codex
 *   reads it ahead of `~/.agents/skills` and lists a skill once per realpath,
 *   so an old copy left there shows up next to the new link.
 */
export function installSkill(client: string | undefined): InstallReport {
  const source = bundledSkillDir();
  const paths = skillPaths();
  const targets = [
    { path: paths.agents, create: true },
    {
      path: paths.claude,
      create: existsSync(paths.claudeConfigDir) || /claude/i.test(client ?? ''),
    },
    { path: paths.codex, create: false },
  ];

  const report: InstallReport = {
    skillFile: join(source, 'SKILL.md'),
    installed: [],
    skipped: [],
    failed: [],
  };
  for (const { path, create } of targets) {
    try {
      const existing = inspect(path, source);
      if (existing.kind === 'current') {
        report.installed.push({ path, how: 'already linked' });
      } else if (existing.kind === 'foreign') {
        report.skipped.push(path);
      } else if (existing.kind === 'our-link' || existing.kind === 'our-copy' || create) {
        report.installed.push({ path, how: place(path, source, existing) });
      }
    } catch (err) {
      report.failed.push({ path, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return report;
}

/**
 * Keep the Monid skill paths that already exist on this CLI: re-point a link
 * to another (or a removed) Monid CLI, and replace a Monid copy of another
 * version. A path the user deleted stays deleted, and someone else's skill
 * is left alone.
 *
 * Runs before every command, so it never prints and never throws.
 */
export function healSkill(): void {
  try {
    const source = bundledSkillDir();
    // A source checkout (`bun run dev`) must not re-point the installed CLI's skill.
    if (!isPackageSkillPath(source)) return;

    const paths = skillPaths();
    for (const path of [paths.agents, paths.claude, paths.codex]) {
      try {
        const existing = inspect(path, source);
        const stale =
          existing.kind === 'our-link' ||
          (existing.kind === 'our-copy' && existing.version !== VERSION);
        if (stale) place(path, source, existing);
      } catch {
        // One unwritable path must not stop the others.
      }
    }
  } catch {
    // The command the user ran matters more than the skill.
  }
}

function skillPaths() {
  const home = homedir();
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  return {
    agents: join(home, '.agents', 'skills', 'monid'),
    claudeConfigDir,
    claude: join(claudeConfigDir, 'skills', 'monid'),
    codex: join(home, '.codex', 'skills', 'monid'),
  };
}

/**
 * The skill directory of the package this process runs from, as a realpath.
 * argv[1] is often the bin symlink, and every link must point at one
 * realpath: Codex lists a skill once per realpath.
 */
function bundledSkillDir(): string {
  let dir = dirname(realpathSync(process.argv[1]));
  while (packageName(join(dir, 'package.json')) !== '@monid-ai/cli') {
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`Could not find the @monid-ai/cli package that ${process.argv[1]} belongs to.`);
    }
    dir = parent;
  }
  return realpathSync(join(dir, 'dist', 'skills', 'monid'));
}

function packageName(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf-8')).name;
  } catch {
    return undefined;
  }
}

function isPackageSkillPath(path: string): boolean {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').endsWith(PACKAGE_SKILL_SUFFIX);
}

function inspect(path: string, source: string): Existing {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { kind: 'missing' };

  if (stat.isSymbolicLink()) {
    if (resolvesTo(path, source)) return { kind: 'current' };
    const target = resolve(dirname(path), readlinkSync(path));
    return isPackageSkillPath(target) ? { kind: 'our-link' } : { kind: 'foreign' };
  }

  const copy = stat.isDirectory() ? readMonidCopy(path) : null;
  return copy ? { kind: 'our-copy', version: copy.version } : { kind: 'foreign' };
}

function resolvesTo(path: string, source: string): boolean {
  try {
    return realpathSync(path) === source;
  } catch {
    return false; // a broken link
  }
}

/**
 * A skill directory this CLI may replace: a `monid` skill it copied
 * (`managed-by: monid-cli`), or an older one saved from monid.ai, whose body
 * tells the agent to install @monid-ai/cli.
 */
function readMonidCopy(dir: string): { version?: string } | null {
  let text: string;
  try {
    text = readFileSync(join(dir, 'SKILL.md'), 'utf-8');
  } catch {
    return null;
  }
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!frontmatter) return null;

  let fields: { name?: unknown; metadata?: Record<string, unknown> } | null;
  try {
    fields = yaml.parse(frontmatter[1]);
  } catch {
    return null;
  }
  if (fields?.name !== 'monid') return null;

  const body = text.slice(frontmatter[0].length);
  const ours = fields.metadata?.['managed-by'] === 'monid-cli' || body.includes('@monid-ai/cli');
  if (!ours) return null;

  const version = fields.metadata?.version;
  return { version: typeof version === 'string' ? version : undefined };
}

/**
 * Put the skill at `path` so an agent never reads a half-written one: build
 * it next to `path`, then rename it into place.
 */
function place(path: string, source: string, existing: Existing): 'linked' | 'copied' {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.monid-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    const how = createAt(temp, source);
    // rename() swaps a link for a link in one step. It cannot replace a
    // directory or put one over a link, and on Windows not even a junction
    // over a junction: those move the old entry aside and delete it last.
    const oneStep =
      existing.kind === 'missing' ||
      (existing.kind === 'our-link' && how === 'linked' && process.platform !== 'win32');
    if (oneStep) {
      renameSync(temp, path);
    } else {
      replaceAside(temp, path);
    }
    return how;
  } catch (err) {
    rmSync(temp, { recursive: true, force: true });
    throw err;
  }
}

/**
 * A link where it stays valid, a copy where it would not: the npx cache is
 * cleared and evicted, and a link outside an installed package is one no
 * later run would recognize as its own. A copy keeps `metadata.version`,
 * which the self-heal compares.
 */
function createAt(temp: string, source: string): 'linked' | 'copied' {
  const linkable = isPackageSkillPath(source) && !source.split(/[\\/]/).includes('_npx');
  if (linkable) {
    try {
      // The type is ignored outside Windows; there it makes a junction,
      // which needs no administrator rights or Developer Mode.
      symlinkSync(source, temp, 'junction');
      return 'linked';
    } catch (err) {
      if (process.platform !== 'win32') throw err;
    }
  }
  cpSync(source, temp, { recursive: true });
  return 'copied';
}

function replaceAside(temp: string, path: string): void {
  const aside = `${temp}-old`;
  renameSync(path, aside);
  try {
    renameSync(temp, path);
  } catch (err) {
    renameSync(aside, path);
    throw err;
  }
  rmSync(aside, { recursive: true, force: true });
}
