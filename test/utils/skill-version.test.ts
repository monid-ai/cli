import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { skillVersion, skillVersionError } from '../../scripts/check-skill-version.js';

const skill = (v: string) => `---\nname: monid\nversion: ${v}\ndescription: >-\n  x\n---\n\n# Monid\nversion: 9.9.9\n`;

describe('skillVersion', () => {
  it('reads the frontmatter version, not a later line', () => {
    expect(skillVersion(skill('0.1.10'))).toBe('0.1.10');
  });

  it('returns null without frontmatter or version', () => {
    expect(skillVersion('# no frontmatter\nversion: 1.0.0')).toBeNull();
    expect(skillVersion('---\nname: monid\n---\n')).toBeNull();
  });
});

describe('skillVersionError', () => {
  it('is null when the skill declares the release version', () => {
    expect(skillVersionError(skill('0.1.11'), '0.1.11')).toBeNull();
  });

  it('rejects a skill that lags the release', () => {
    const err = skillVersionError(skill('0.1.10'), '0.1.11');
    expect(err).toContain('declares version 0.1.10');
    expect(err).toContain('release is 0.1.11');
  });

  it('rejects a skill without a version', () => {
    expect(skillVersionError('---\nname: monid\n---\n', '0.1.11')).toContain('no `version:`');
  });

  it('accepts the SKILL.md in the repo for its own declared version', () => {
    const md = readFileSync('./skills/monid/SKILL.md', 'utf-8');
    const v = skillVersion(md)!;
    expect(skillVersionError(md, v)).toBeNull();
  });
});

describe('check-skill-version script', () => {
  const run = (v: string) =>
    Bun.spawnSync(['bun', 'run', 'scripts/check-skill-version.ts', v], { stderr: 'pipe', stdout: 'pipe' });

  it('exits 1 for a release the skill does not declare', () => {
    expect(run('99.0.0').exitCode).toBe(1);
  });

  it('exits 0 for the declared version and skips pre-release builds', () => {
    const declared = skillVersion(readFileSync('./skills/monid/SKILL.md', 'utf-8'))!;
    expect(run(`v${declared}`).exitCode).toBe(0);
    expect(run('99.0.0-dev.20260101').exitCode).toBe(0);
  });
});
