import { randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import yaml from 'yaml';

/**
 * An installed CLI keeps its skill at a path ending here: npm, pnpm and bun
 * global installs all lay the package out under `@monid-ai/cli`. A link to
 * such a path is ours, and a CLI running from anywhere else is a source
 * checkout.
 */
const PACKAGE_SKILL_SUFFIX = '/@monid-ai/cli/dist/skills/monid';

export interface InstallReport {
  /** The canonical copy's SKILL.md, which every installed path serves. */
  skillFile: string;
  installed: { path: string; how: 'copied' | 'linked' | 'up to date' | 'already linked' }[];
  /** Paths holding a skill this CLI did not install. */
  skipped: string[];
  failed: { path: string; error: string }[];
}

/** What a skill path holds now. `current`: it already serves the canonical copy. */
type Existing =
  | { kind: 'missing' }
  | { kind: 'current' }
  | { kind: 'our-link' }
  | { kind: 'our-copy' }
  | { kind: 'foreign' };

/**
 * Install the skill bundled with this CLI the way `npx skills` does: one
 * canonical copy, and links to it from the agents that read elsewhere.
 * Nothing points into the package, so an agent writing to its skill never
 * changes the CLI's own file.
 *
 * - `~/.agents/skills/monid`: always; the canonical copy.
 * - Claude Code's user skills: when its config directory exists or the
 *   client is Claude.
 * - `~/.codex/skills/monid`: only when a Monid skill is already there. Codex
 *   reads it ahead of `~/.agents/skills` and lists a skill once per realpath,
 *   so an old copy left there shows up next to the canonical one.
 */
export function installSkill(client: string | undefined): InstallReport {
  const source = bundledSkillDir();
  const paths = skillPaths();
  const report: InstallReport = {
    skillFile: join(paths.agents, 'SKILL.md'),
    installed: [],
    skipped: [],
    failed: [],
  };

  // Every link below leads to the canonical copy; without it there is nothing to link.
  try {
    const existing = inspect(paths.agents);
    if (existing.kind === 'foreign') {
      report.skipped.push(paths.agents);
      return report;
    }
    if (existing.kind === 'our-copy' && sameFiles(paths.agents, source)) {
      report.installed.push({ path: paths.agents, how: 'up to date' });
    } else {
      report.installed.push({
        path: paths.agents,
        how: place(paths.agents, existing, (temp) => copy(source, temp)),
      });
    }
  } catch (err) {
    report.failed.push({ path: paths.agents, error: err instanceof Error ? err.message : String(err) });
    return report;
  }

  const links = [
    {
      path: paths.claude,
      create: existsSync(paths.claudeConfigDir) || /claude/i.test(client ?? ''),
    },
    { path: paths.codex, create: false },
  ];
  for (const { path, create } of links) {
    try {
      const existing = inspect(path, paths.agents);
      if (existing.kind === 'current') {
        report.installed.push({ path, how: 'already linked' });
      } else if (existing.kind === 'foreign') {
        report.skipped.push(path);
      } else if (existing.kind !== 'missing' || create) {
        report.installed.push({
          path,
          how: place(path, existing, (temp) => link(temp, paths.agents, source)),
        });
      }
    } catch (err) {
      report.failed.push({ path, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return report;
}

/**
 * Keep the Monid skill paths that already exist in line with this CLI's
 * skill. It compares bytes, not versions: an upgrade changes the bundled
 * file, and an agent may have written over the canonical copy through a link.
 *
 * - `~/.agents/skills/monid`: a Monid copy that differs is copied again.
 * - Claude and Codex: a Monid link that does not lead to the canonical copy
 *   is pointed at it, if that copy is there; a Monid copy that differs is
 *   copied again.
 *
 * A path the user deleted stays deleted, and someone else's skill is left
 * alone. Runs before every command, so it never prints and never throws.
 */
export function healSkill(): void {
  try {
    const source = bundledSkillDir();
    // A source checkout (`bun run dev`) must not overwrite the installed CLI's skill.
    if (!isPackageSkillPath(source)) return;

    const paths = skillPaths();
    let canonicalIsOurs = false;
    try {
      const existing = inspect(paths.agents);
      canonicalIsOurs = existing.kind === 'our-copy' || existing.kind === 'our-link';
      const current = existing.kind === 'our-copy' && sameFiles(paths.agents, source);
      if (canonicalIsOurs && !current) place(paths.agents, existing, (temp) => copy(source, temp));
    } catch {
      // One unwritable path must not stop the others.
    }

    for (const path of [paths.claude, paths.codex]) {
      try {
        const existing = inspect(path, paths.agents);
        if (existing.kind === 'our-link' && canonicalIsOurs) {
          place(path, existing, (temp) => link(temp, paths.agents, source));
        } else if (existing.kind === 'our-copy' && !sameFiles(path, source)) {
          place(path, existing, (temp) => copy(source, temp));
        }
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
 * argv[1] is often the bin symlink.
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

/** `canonical` is given for the paths that should lead to the canonical copy. */
function inspect(path: string, canonical?: string): Existing {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return { kind: 'missing' };

  // By realpath, so this also holds when the whole skills directory is a
  // link to ~/.agents/skills: replacing that path would replace the copy.
  if (canonical && sameRealpath(path, canonical)) return { kind: 'current' };

  if (stat.isSymbolicLink()) {
    const target = resolve(dirname(path), readlinkSync(path));
    return isPackageSkillPath(target) ? { kind: 'our-link' } : { kind: 'foreign' };
  }

  return stat.isDirectory() && isMonidCopy(path) ? { kind: 'our-copy' } : { kind: 'foreign' };
}

function sameRealpath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false; // a broken link, or a missing canonical copy
  }
}

/** Whether every file of `source` is in `dir` with the same bytes. */
function sameFiles(dir: string, source: string): boolean {
  try {
    return readdirSync(source, { withFileTypes: true }).every((entry) => {
      const from = join(source, entry.name);
      const to = join(dir, entry.name);
      return entry.isDirectory() ? sameFiles(to, from) : readFileSync(to).equals(readFileSync(from));
    });
  } catch {
    return false;
  }
}

/**
 * A skill directory this CLI may replace: a `monid` skill it copied
 * (`managed-by: monid-cli`), or an older one saved from monid.ai, whose body
 * tells the agent to install @monid-ai/cli.
 */
function isMonidCopy(dir: string): boolean {
  let text: string;
  try {
    text = readFileSync(join(dir, 'SKILL.md'), 'utf-8');
  } catch {
    return false;
  }
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!frontmatter) return false;

  let fields: { name?: unknown; metadata?: Record<string, unknown> } | null;
  try {
    fields = yaml.parse(frontmatter[1]);
  } catch {
    return false;
  }
  if (fields?.name !== 'monid') return false;

  const body = text.slice(frontmatter[0].length);
  return fields.metadata?.['managed-by'] === 'monid-cli' || body.includes('@monid-ai/cli');
}

/**
 * Put the skill at `path` so an agent never reads a half-written one: build
 * it next to `path` with `create`, then rename it into place.
 */
function place(
  path: string,
  existing: Existing,
  create: (temp: string) => 'copied' | 'linked',
): 'copied' | 'linked' {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.monid-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    const how = create(temp);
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

function copy(source: string, temp: string): 'copied' {
  cpSync(source, temp, { recursive: true });
  return 'copied';
}

/**
 * A relative link to the canonical copy, worked out from the directory the
 * link really sits in: a Claude profile's `skills` may itself be a link to
 * `~/.claude/skills`. A copy where no link can be made.
 */
function link(temp: string, canonical: string, source: string): 'linked' | 'copied' {
  const target = relative(
    realpathSync(dirname(temp)),
    join(realpathSync(dirname(canonical)), basename(canonical)),
  );
  try {
    // The type is ignored outside Windows; there it makes a junction,
    // which needs no administrator rights or Developer Mode.
    symlinkSync(target, temp, 'junction');
    return 'linked';
  } catch {
    return copy(source, temp);
  }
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
