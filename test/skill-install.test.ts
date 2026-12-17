import { describe, it, expect } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');

/** The top-level frontmatter keys of a SKILL.md and the folded description. */
function frontmatter(md: string): { name?: string; description: string; keys: string[] } {
  const match = md.match(/^---\n([\s\S]*?)\n---\n/);
  if (!match) throw new Error('no frontmatter');
  const lines = match[1].split('\n');
  const keys = lines.filter((l) => /^[a-z]/.test(l)).map((l) => l.split(':')[0]);
  const name = lines.find((l) => l.startsWith('name:'))?.slice('name:'.length).trim();
  const start = lines.findIndex((l) => l.startsWith('description:'));
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => !l.startsWith('  '));
  const description = rest
    .slice(0, end === -1 ? undefined : end)
    .map((l) => l.trim())
    .join(' ');
  return { name, description, keys };
}

// `npx skills add monid-ai/cli` installs every skill under skills/<name>/SKILL.md.
describe('skill installable with npx', () => {
  it('skills/ holds exactly one skill, monid', () => {
    const dirs = readdirSync(join(root, 'skills'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    expect(dirs).toEqual(['monid']);
    expect(existsSync(join(root, 'skills/monid/SKILL.md'))).toBe(true);
  });

  it('has a name matching its directory and a description the installer accepts', () => {
    const fm = frontmatter(readFileSync(join(root, 'skills/monid/SKILL.md'), 'utf-8'));
    expect(fm.name).toBe('monid');
    expect(fm.description.length).toBeGreaterThan(0);
    expect(fm.description.length).toBeLessThanOrEqual(1024);
  });

  it('installs the setup skill, which carries no version to compare with the CLI', () => {
    // The full skill (skill-src) is stamped with the CLI version at build time and
    // written by `monid skill get`; the copy npx installs must not claim a version.
    const fm = frontmatter(readFileSync(join(root, 'skills/monid/SKILL.md'), 'utf-8'));
    expect(fm.keys).not.toContain('metadata');
    expect(fm.keys).not.toContain('version');
  });

  it('documents both npx install commands in the README', () => {
    const readme = readFileSync(join(root, 'README.md'), 'utf-8');
    expect(readme).toContain('npx skills add monid-ai/cli');
    expect(readme).toContain('npx -y @monid-ai/cli@latest skill get -o');
  });
});
