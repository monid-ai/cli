import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from '@cliffy/command';
import { handleError } from '../../utils/error.js';
import { filePathOption } from '../../utils/msys.js';

// The build bundles the CLI into dist/cli.js and ships the skill at
// dist/skills/monid/SKILL.md, so this is the skill of the `monid` that runs,
// however it was installed. Run from source, nothing is at this path.
const SKILL_PATH = fileURLToPath(new URL('./skills/monid/SKILL.md', import.meta.url));

/** The shipped skill's bytes; a source checkout has none and is told how to get one. */
function readShippedSkill(): Buffer {
  try {
    return readFileSync(SKILL_PATH);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `The skill file is missing: ${SKILL_PATH}. It ships only in the built package; from a source checkout, run "bun run build", then "node dist/index.js skill get".`,
      );
    }
    throw err;
  }
}

/** Write the skill to `path` and nothing else; a failure names `path`. */
function writeSkill(skill: Buffer, path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, skill);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Couldn't write the skill to ${path} (${message}).`);
  }
}

export const skillGetCommand = new Command()
  .name('get')
  .description('Print the skill that ships with this CLI, or write it to a file.')
  .option('-o, --output <file:string>', 'Write the skill to this file, creating missing parent directories.', { value: filePathOption })
  .action(({ output }) => {
    try {
      const skill = readShippedSkill();
      if (output) {
        writeSkill(skill, output);
        console.log(`Skill written to ${output}`);
      } else {
        process.stdout.write(skill);
      }
    } catch (err) {
      handleError(err);
    }
  });
