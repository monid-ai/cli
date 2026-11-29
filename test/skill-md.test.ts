import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const skill = readFileSync(join(import.meta.dir, '../skills/monid/SKILL.md'), 'utf-8');

describe('SKILL.md Windows Git Bash guidance', () => {
  it('tells agents to set MSYS_NO_PATHCONV=1 in Workflow, before Troubleshooting', () => {
    const workflow = skill.indexOf('\n## Workflow');
    const firstCommand = skill.indexOf('```bash', workflow);
    const troubleshooting = skill.indexOf('\n## Troubleshooting');
    const mention = skill.indexOf('MSYS_NO_PATHCONV=1');
    expect(workflow).toBeGreaterThan(-1);
    expect(mention).toBeGreaterThan(workflow);
    // the instruction comes before the first command of the workflow
    expect(mention).toBeLessThan(firstCommand);
    expect(mention).toBeLessThan(troubleshooting);
  });

  it('names both -e and -o as affected arguments', () => {
    const workflow = skill.slice(skill.indexOf('\n## Workflow'), skill.indexOf('```bash', skill.indexOf('\n## Workflow')));
    expect(workflow).toContain('-e /');
    expect(workflow).toContain('-o /');
  });
});
