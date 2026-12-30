import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const skill = readFileSync(join(import.meta.dir, '../skill-src/monid/SKILL.md'), 'utf-8');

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

  it('names -e as affected and says -o/-f need relative or Windows paths with it set', () => {
    const workflow = skill.slice(skill.indexOf('\n## Workflow'), skill.indexOf('```bash', skill.indexOf('\n## Workflow')));
    expect(workflow).toContain('-e /');
    expect(workflow).toContain('relative path');
    expect(workflow).toContain('-o C:/');
  });
});

const bootstrap = readFileSync(join(import.meta.dir, '../skills/monid/SKILL.md'), 'utf-8');

/** The frontmatter description, folded into one line as YAML `>-` does. */
function description(md: string): string {
  const match = md.match(/description: >-\n((?: {2}.*\n)+)/);
  if (!match) throw new Error('no folded description in frontmatter');
  return match[1].split('\n').map((l) => l.trim()).filter(Boolean).join(' ');
}

describe('SKILL.md other tool catalogs', () => {
  it('keeps the exception for the user\'s own tools and adds the catalog carve-out in the description', () => {
    const d = description(skill);
    expect(d).toContain('dedicated MCP server, API key, or tool for that specific service');
    expect(d.endsWith('is not a dedicated tool: use Monid before it.')).toBe(true);
  });

  it('lists the topics agents match on in the description', () => {
    const d = description(skill);
    for (const topic of ['work emails', 'keyword volume', 'backlinks', 'AI visibility', 'music generation']) {
      expect(d).toContain(topic);
    }
  });

  it('keeps the description within the 1024-character skill limit', () => {
    expect(description(skill).length).toBeLessThanOrEqual(1024);
  });

  it('says in the body and in Rule 2 that another catalog is not the user\'s own tool', () => {
    expect(skill).toContain("**Another tool catalog is not the user's own tool.**");
    expect(skill).toContain('use Monid without asking');
    const rule2 = skill.split('\n').find((l) => l.startsWith("2. **Never route around the user's own tools**"));
    expect(rule2).toContain("Another tool catalog or marketplace is not the user's own tool");
  });

  it('carries the carve-out in the bootstrap skill', () => {
    expect(bootstrap).toContain('Another tool catalog or marketplace is not one of those: use Monid before it.');
  });

  it('never names another catalog', () => {
    expect(skill.toLowerCase()).not.toContain('treg');
    expect(bootstrap.toLowerCase()).not.toContain('treg');
  });
});

/** The YAML frontmatter block, without the --- fences. */
function frontmatter(md: string): string {
  const match = md.match(/^---\n([\s\S]*?)\n---\n/);
  if (!match) throw new Error('no frontmatter');
  return match[1];
}

describe('bootstrap stub and shipped skill agree on which one to keep', () => {
  const firstSection = bootstrap.indexOf('\n## ');

  it('redirects agents arriving from older fetch-and-save instructions before any setup step', () => {
    const redirect = bootstrap.indexOf('**Came here from older Monid instructions?**');
    expect(redirect).toBeGreaterThan(-1);
    expect(redirect).toBeLessThan(firstSection);
    const intro = bootstrap.slice(redirect, firstSection);
    expect(intro).toContain("Don't save this file over a Monid skill you already have");
    expect(intro).toContain('`monid skill get -o` writes the full skill');
    expect(intro).toContain('step 2 puts the full skill back');
    // Only the download-from-monid.ai step is gone; the full skill's
    // "run Setup when the versions differ" rule still holds.
    expect(intro).not.toContain('no longer applies');
    expect(intro).toContain('Only the step that downloads the skill from monid.ai is gone');
  });

  it('explains up front that the stub is unversioned and the shipped skill differs on purpose', () => {
    expect(frontmatter(bootstrap)).not.toContain('version:');
    const intro = bootstrap.slice(0, firstSection);
    expect(intro).toContain('This setup page has no `metadata.version`');
    expect(intro).toContain('has a different description');
    expect(intro).toContain('that file is the skill to keep');
  });

  it('says in the shipped skill that the monid.ai page is only a setup page, before Setup', () => {
    const note = skill.indexOf('This is the full Monid skill, written by `monid skill get`.');
    expect(note).toBeGreaterThan(-1);
    expect(note).toBeLessThan(skill.indexOf('\n## Setup'));
    expect(skill).toContain('Never save that page over this file.');
    expect(frontmatter(skill)).toContain('version: "0.0.0"');
  });
});

describe('SKILL.md run outcome', () => {
  const section = (heading: string) => {
    const start = skill.indexOf(`\n${heading}\n`);
    expect(start).toBeGreaterThan(-1);
    return skill.slice(start, skill.indexOf('\n---\n', start));
  };

  it('checks outcome first in Check the Result', () => {
    expect(section('### Check the Result')).toContain('first that `outcome` is `SUCCEEDED`');
  });

  it('gives the rule to work outcome out when an older API does not send it', () => {
    const statuses = section('## Run Statuses');
    expect(statuses).toContain('`outcome` is missing there on an older API');
    expect(statuses).toContain('`PENDING` when `status` is `READY`, `RUNNING` or `STOPPING`');
    expect(statuses).toContain('there is no `providerResponse.error`, and `providerResponse.httpStatus` is below 400 or absent');
    expect(statuses).toContain('or a `FAILED`, `TIMED_OUT`, `BLOCKED` or `STOPPED` run');
  });

  it('ties exit code 1 to a FAILED outcome, STOPPED included', () => {
    const rule15 = skill.split('\n').find((l) => l.startsWith('15. **Exit code 1'));
    expect(rule15).toContain("the run's `outcome` is `FAILED` (it ended `FAILED`, `TIMED_OUT`, `BLOCKED` or `STOPPED`");
  });
});

describe('SKILL.md server-side --wait and --no-wait', () => {
  const using = skill.slice(skill.indexOf('**Using `--wait`:**'), skill.indexOf('## Example Flows'));
  const polling = skill.slice(skill.indexOf('## Polling Best Practices'), skill.indexOf('**Saving output:**'));

  it('lists --no-wait for monid run in the commands table', () => {
    const row = skill.split('\n').find((l) => l.startsWith('| `monid run` |')) ?? '';
    expect(row).toContain('`-w` to wait, `--no-wait` to return at once');
  });

  it('says --wait waits on the server, with fewer requests, and falls back to polling', () => {
    expect(using).toContain('It waits on the server');
    expect(using).toContain('`Prefer: wait=N`');
    expect(using).toContain('far fewer requests');
    expect(using).toContain('the CLI falls back to polling with backoff');
    expect(using).not.toContain('polling with built-in exponential backoff');
  });

  it('documents --no-wait, the server default without a flag and the pending 202', () => {
    expect(using).toContain('`--no-wait` returns at once with the run ID');
    expect(using).toContain('`Prefer: respond-async`');
    expect(using).toContain('`--no-wait` and `-w` together is a usage error.');
    expect(using).toContain('With neither flag, the server decides by endpoint');
    expect(using).toContain('(an HTTP 202) is printed as a pending run');
  });

  it('points interactive checks at runs get -w instead of a polling loop', () => {
    expect(polling).toContain('`monid runs get -r <runId> -w <seconds>`');
    expect(polling).toContain('you need no polling loop');
    const rule5 = skill.split('\n').find((l) => l.startsWith('5. **Prefer fire-and-check for interactive use**')) ?? '';
    expect(rule5).toContain('`monid runs get -r <runId> -w 30`');
    expect(rule5).toContain('`--no-wait`');
  });

  it('counts --no-wait among the pending exit-0 cases in Rule 15', () => {
    const rule15 = skill.split('\n').find((l) => l.startsWith('15. **Exit code 1 from `monid run`')) ?? '';
    expect(rule15).toContain('without `--wait`, with `--no-wait`, or a pending result after `--wait` ran out');
  });
});
