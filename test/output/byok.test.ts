import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  formatDiscoverResults,
  formatInspectResult,
  formatPriceCompact,
} from '../../src/output/format.js';
import type { DiscoverResponse, InspectResponse, Price } from '../../src/api/types.js';

// The API's answers for a workspace that runs Exa /search on its own
// credentials with fallback on (monid-services MR !1268): the price card,
// the hint and the note are the API's own, from
// `services/api/routes/_shared/byok-catalog.ts`.
const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url)), 'utf-8')) as T;

/** Strip ANSI color codes so assertions are stable regardless of chalk state. */
function plain(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\u001b\[[0-9;]*m/g, '');
}

function capture(fn: () => void): string {
  const original = console.log;
  const lines: string[] = [];
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  try {
    fn();
  } finally {
    console.log = original;
  }
  return plain(lines.join('\n'));
}

const perCall = (value: number) =>
  ({ type: 'PER_CALL', amount: { value, currency: 'USD' } }) as unknown as Price;

/** The fixture with Exa /search priced per call, and its fallback setting. */
function discover(fallback: boolean | undefined): DiscoverResponse {
  const data = fixture<DiscoverResponse>('discover-byok.json');
  const exa = data.results[0];
  exa.price = perCall(0.007);
  if (fallback === undefined) {
    delete exa.byok;
    delete data.hints;
  } else {
    exa.byok = { enabled: true, fallback };
  }
  return data;
}

function inspect(fallback: boolean | undefined): InspectResponse {
  const data = fixture<InspectResponse>('inspect-byok.json');
  if (fallback === undefined) {
    delete data.byok;
    data.notes = data.notes?.slice(1);
  } else {
    data.byok = { enabled: true, fallback };
  }
  return data;
}

const lines = (out: string) => out.split('\n');
/** The line holding `needle`, and the one under it (a cell's second line). */
const rowOf = (out: string, needle: string) => {
  const all = lines(out);
  const i = all.findIndex((l) => l.includes(needle));
  return [all[i] ?? '', all[i + 1] ?? ''];
};

describe('discover: an endpoint on the workspace\'s own credentials', () => {
  it('says the vendor bills it, then fallback on and the price a fallback is estimated from', () => {
    const out = capture(() => formatDiscoverResults(discover(true)));
    const [first, second] = rowOf(out, 'exa ');
    expect(first).toContain('BYOK: vendor bills');
    expect(second).toContain('fallback on: $0.007/call');
  });

  it('never shows the price card on its own: the only $ amount of the row follows "fallback on:"', () => {
    const out = capture(() => formatDiscoverResults(discover(true)));
    const [first, second] = rowOf(out, 'exa ');
    expect(first).not.toContain('$');
    expect(second.match(/\$[0-9.]+/g)).toEqual(['$0.007']);
    expect(second).toMatch(/fallback on: \$0\.007\/call/);
  });

  it('with fallback off, says so and leaves the price card out of the row', () => {
    const out = capture(() => formatDiscoverResults(discover(false)));
    const [first, second] = rowOf(out, 'exa ');
    expect(first).toContain('BYOK: vendor bills');
    expect(second).toContain('fallback off');
    expect(`${first}\n${second}`).not.toContain('$');
  });

  it('keeps the other results\' price cells and prints the API\'s page hint', () => {
    const data = discover(true);
    const out = capture(() => formatDiscoverResults(data));
    expect(rowOf(out, 'tinyfish')[0]).toContain('$0.005/call');
    expect(out).toContain(`your own credentials: ${data.hints!['your own credentials']}`);
    expect(out).toContain("Monid charges nothing for a call on them, and the vendor bills your account.");
  });

  it('renders the price card as it is when nothing is marked', () => {
    const out = capture(() => formatDiscoverResults(discover(undefined)));
    const [first, next] = rowOf(out, 'exa ');
    expect(first).toContain('$0.007/call');
    // One line per row: the next line is the next result.
    expect(next.startsWith('tinyfish')).toBe(true);
    expect(out).not.toContain('BYOK');
    expect(out).not.toContain('fallback');
    expect(out).not.toContain('Hints');
  });

  it('works on the API\'s own Exa price card (TIERED, no default)', () => {
    const data = fixture<DiscoverResponse>('discover-byok.json');
    const out = capture(() => formatDiscoverResults(data));
    const [, second] = rowOf(out, 'exa ');
    expect(second).toContain(`fallback on: ${plain(formatPriceCompact(data.results[0].price))}`);
  });
});

describe('inspect: an endpoint on the workspace\'s own credentials', () => {
  /** The `Pricing` section, up to the next section. */
  const pricing = (out: string) => out.slice(out.indexOf('Pricing'), out.indexOf('\n\n', out.indexOf('Pricing')));

  for (const fallback of [true, false]) {
    it(`opens Pricing with one line that points to Notes, before the card (fallback ${fallback ? 'on' : 'off'})`, () => {
      const section = pricing(capture(() => formatInspectResult(inspect(fallback))));
      expect(lines(section).slice(1, 3)).toEqual(['  BYOK, see the Notes section', '  Type:   TIERED']);
    });
  }

  it('leaves who bills a call to the API: its note is the only place that says it', () => {
    const out = capture(() => formatInspectResult(inspect(true)));
    expect(out.match(/vendor bills/g)).toHaveLength(1);
  });

  it('keeps the API\'s note first in Notes', () => {
    const data = inspect(true);
    const out = capture(() => formatInspectResult(data));
    const notes = out.slice(out.indexOf('\nNotes'));
    expect(lines(notes)[2]).toBe(`  - ${data.notes![0]}`);
  });

  it('adds nothing when nothing is marked', () => {
    const out = capture(() => formatInspectResult(inspect(undefined)));
    expect(lines(pricing(out))[1]).toBe('  Type:   TIERED');
    expect(out).not.toContain('BYOK');
    expect(out).not.toContain('Fallback');
  });
});
