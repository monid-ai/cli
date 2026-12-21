import { describe, it, expect } from 'bun:test';
import { formatDiscoverResults } from '../../src/output/format.js';
import type { DiscoverResponse, DiscoverResult, Price } from '../../src/api/types.js';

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

const price = { type: 'PER_CALL', amount: { value: 0.01, currency: 'USD' } } as unknown as Price;

function discover(description: string): DiscoverResponse {
  const r: DiscoverResult = {
    provider: 'dataforseo',
    providerName: 'DataForSEO',
    endpoint: '/labs/keyword-ideas',
    description,
    price,
    score: 0.9,
    tags: [],
  };
  return { query: 'keyword planning', count: 1, results: [r] };
}

/** Collapse the wrapped column back into one line of words. */
const words = (s: string) => s.replace(/\s+/g, ' ');

describe('discover: Description column', () => {
  it('shows the whole one-line description (wrapped, not cut at ~50 chars)', () => {
    const description =
      'Keyword ideas for seed keywords: returns search volume, CPC, competition and keyword difficulty per idea.';
    const out = capture(() => formatDiscoverResults(discover(description)));
    expect(words(out)).toContain(description);
    expect(out).not.toContain('...');
  });

  it('wraps the description so no table line grows unbounded', () => {
    const description =
      'Keyword ideas for seed keywords: returns search volume, CPC, competition and keyword difficulty per idea.';
    const out = capture(() => formatDiscoverResults(discover(description)));
    const descLines = out.split('\n').filter((l) => /keyword|difficulty|volume/i.test(l));
    expect(descLines.length).toBeGreaterThan(1);
  });

  it('caps a runaway description at a word boundary', () => {
    const description = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ');
    const out = capture(() => formatDiscoverResults(discover(description)));
    const flat = words(out);
    expect(flat).toContain('word0 word1 word2');
    expect(flat).not.toContain('word79');
    expect(flat).toMatch(/word\d+\.\.\./);
  });
});
