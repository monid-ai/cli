import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  BYOK_FALLBACK_OFF,
  BYOK_FALLBACK_ON,
  BYOK_INSPECT_MARK,
  BYOK_PRICE_LABEL,
} from '../src/output/format.js';

const skill = readFileSync(
  fileURLToPath(new URL('../skill-src/monid/SKILL.md', import.meta.url)),
  'utf-8',
);

const HEADING = '### Your Own Credentials (BYOK)';
const start = skill.indexOf(HEADING);
const section = start === -1 ? '' : skill.slice(start, skill.indexOf('\n### ', start + 1));

describe('SKILL.md: endpoints on the workspace\'s own credentials', () => {
  it('has the section, before the commands', () => {
    expect(start).toBeGreaterThan(-1);
    expect(start).toBeLessThan(skill.indexOf('\n## Commands'));
  });

  it('quotes the words discover and inspect print and names the -j field', () => {
    expect(section).toContain(`\`${BYOK_PRICE_LABEL}\``);
    expect(section).toContain(`\`${BYOK_FALLBACK_ON}: <price>\``);
    expect(section).toContain(`\`${BYOK_FALLBACK_OFF}\``);
    expect(section).toContain(`\`${BYOK_INSPECT_MARK}\``);
    expect(section).toContain('byok: { "enabled": true, "fallback": true }');
  });

  it('says Monid does not charge such a call and the vendor bills it, and not to quote the price card', () => {
    expect(section).toContain("not charged by Monid: the vendor bills the workspace's account");
    expect(section).toContain('Never quote the price card as its cost');
  });

  it('says what bounds a fallback, that it can cost more than the estimate, and what maxCost does with the CLI', () => {
    expect(section).toContain('estimated from the price card');
    expect(section).toContain("within the request's `maxCost` and the wallet, budget and run cap allow it");
    expect(section).toContain('which can be more than the estimate');
    expect(section).toContain('`maxCost: 0` rules out a paid fallback');
    expect(section).toContain('`monid run` has no option to send a `maxCost`, so with the CLI a paid fallback is possible');
    expect(section).toContain('"Fall back to Monid\'s key"');
    // The settings route answers 403 to anyone but an admin.
    expect(section).toContain('Only a workspace admin can rule it out');
  });

  it('tells the agent to say who bills such a call before any price', () => {
    expect(section).toContain('say who bills it first; mention the price card only as what a fallback is estimated from');
  });

  it('never says such a call is free or that a fallback costs exactly the price shown', () => {
    expect(section).not.toMatch(/\b(?:is|are|runs?|costs?) (?:free|\$0)\b/i);
    expect(section).not.toMatch(/exactly/i);
  });

  it('Rule 8 points at the section', () => {
    const rule8 = skill.split('\n').find((l) => l.startsWith('8. **Report costs when relevant**'));
    expect(rule8).toContain('billed by the vendor, not by Monid');
    expect(rule8).toContain('(#your-own-credentials-byok)');
  });
});
