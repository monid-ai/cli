import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import yaml from 'yaml';

const repo = resolve(import.meta.dir, '../..');
const template = readFileSync(join(repo, 'skill-src/monid/SKILL.md'), 'utf-8');

// The build reads ./package.json, so it runs in a scratch directory whose
// package.json carries a version other than the template's 0.0.0
// placeholder: with 0.0.0 a build that never stamped the version would pass.
const version = '9.8.7';
let cwd: string;
let build: ReturnType<typeof Bun.spawnSync>;

beforeAll(() => {
  cwd = mkdtempSync(join(tmpdir(), 'monid-build-'));
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: '@monid-ai/cli', version }));
  for (const dir of ['src', 'skill-src', 'node_modules']) {
    symlinkSync(join(repo, dir), join(cwd, dir));
  }
  build = Bun.spawnSync([process.execPath, join(repo, 'scripts/build.ts')], { cwd });
});

afterAll(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('bun run build', () => {
  it('ships the skill stamped with the package version, otherwise identical to the template', () => {
    expect(build.exitCode).toBe(0);

    const shipped = readFileSync(join(cwd, 'dist/skills/monid/SKILL.md'), 'utf-8');
    const frontmatter = yaml.parse(shipped.split('---')[1]);
    expect(frontmatter.metadata.version).toBe(version);
    expect(shipped.replace(`  version: "${version}"`, '  version: "0.0.0"')).toBe(template);
  });
});
