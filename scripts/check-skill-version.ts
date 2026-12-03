import { readFileSync } from 'node:fs';

/**
 * The skill tells agents that the CLI and the skill versions must always
 * match, and the CLI sends them to https://monid.ai/SKILL.md after an update.
 * So the SKILL.md in a release must declare the version being released.
 */

/** Read `version:` from the YAML frontmatter of a SKILL.md. */
export function skillVersion(skillMd: string): string | null {
  const frontmatter = skillMd.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!frontmatter) return null;
  const line = frontmatter[1]!.match(/^version:\s*["']?([^\s"']+)["']?\s*$/m);
  return line ? line[1]! : null;
}

/** Returns an error message when the skill does not declare `releaseVersion`, else null. */
export function skillVersionError(skillMd: string, releaseVersion: string): string | null {
  const declared = skillVersion(skillMd);
  if (declared === null) {
    return 'skills/monid/SKILL.md has no `version:` in its frontmatter.';
  }
  if (declared !== releaseVersion) {
    return (
      `skills/monid/SKILL.md declares version ${declared} but the release is ${releaseVersion}. ` +
      `Bump the skill version on main (and merge it) before publishing the release.`
    );
  }
  return null;
}

if (import.meta.main) {
  // Default to package.json: the release workflow sets it from the tag
  // (`npm version`) just before `npm publish` runs prepublishOnly.
  const releaseVersion = (
    process.argv[2] ?? JSON.parse(readFileSync('./package.json', 'utf-8')).version
  ).replace(/^v/, '');
  if (releaseVersion.includes('-')) {
    // Pre-release builds (the `dev` tag published on every push to main).
    console.log(`Skipping the SKILL.md version check for ${releaseVersion}.`);
    process.exit(0);
  }
  const error = skillVersionError(
    readFileSync('./skills/monid/SKILL.md', 'utf-8'),
    releaseVersion,
  );
  if (error) {
    console.error(error);
    process.exit(1);
  }
  console.log(`SKILL.md version ${releaseVersion} matches the release.`);
}
