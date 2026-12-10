// TZ is pinned BEFORE any Date formatting so assertions are deterministic
// regardless of the machine running the tests (bun/node honor process.env.TZ
// on POSIX for subsequent Date operations).
process.env.TZ = 'America/Los_Angeles';

import { describe, it, expect } from 'bun:test';
import { formatDate, formatInspectResult } from '../../src/output/format.js';
import type { InspectResponse } from '../../src/api/types.js';

describe('formatDate', () => {
  it('renders local date WITH time (timezone shift is visible, not silent)', () => {
    // 02:00 UTC on Jul 14 IS Jul 13 in Los Angeles — that's correct local
    // rendering, and the included time makes it unambiguous (the old
    // date-only render looked like a wrong-day bug).
    const out = formatDate('2026-07-14T02:00:00.000Z');
    expect(out).toContain('Jul 13, 2026');
    expect(out).toMatch(/\d{1,2}:\d{2}/); // time-of-day present
    expect(out).toContain('PM'); // 19:00 local
  });

  it('keeps the local calendar day when no shift applies', () => {
    const out = formatDate('2026-07-14T20:00:00.000Z'); // 13:00 in LA
    expect(out).toContain('Jul 14, 2026');
    expect(out).toMatch(/\d{1,2}:\d{2}/);
  });

  it('distinguishes Created vs Completed on the same day (time not dropped)', () => {
    const created = formatDate('2026-07-14T23:51:03.193Z');
    const completed = formatDate('2026-07-14T23:51:17.903Z');
    // Same minute here — but a run spanning minutes must never collapse:
    const later = formatDate('2026-07-14T23:59:00.000Z');
    expect(created).not.toBe(later);
    expect(created.slice(0, 12)).toBe(completed.slice(0, 12)); // same day
  });

  it('falls back to the raw input for unparseable dates (never "Invalid Date")', () => {
    expect(formatDate('not-a-date')).toBe('not-a-date');
    expect(formatDate('')).toBe('');
  });
});

// Ungated tiers (`when` absent) are covered by test/output/price.test.ts;
// these are the shapes that PR left out: an explicit null gate, a null
// price card, and null input param groups.
describe('formatInspectResult tolerates missing fields', () => {
  const base = {
    id: 'x',
    provider: 'p',
    providerName: 'P',
    endpoint: '/e',
    description: 'Desc',
  };

  function render(data: unknown): string {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => {
      lines.push(a.join(' '));
    };
    try {
      formatInspectResult(data as InspectResponse);
    } finally {
      console.log = orig;
    }
    return lines.join('\n');
  }

  it('PER_UNIT_MATRIX variant with null `when`', () => {
    const out = render({
      ...base,
      price: {
        type: 'PER_UNIT_MATRIX',
        amount: { type: 'PER_CALL', amount: '0.01', currency: 'USD' },
        variants: [{ when: null, label: 'Cell', price: { type: 'PER_CALL', amount: '0.01', currency: 'USD' } }],
      },
    });
    expect(out).toContain('Cell');
    // No dangling "null:" or empty ": " gate prefix before the amount.
    expect(out).not.toContain('null');
    expect(out).not.toMatch(/-\s*:/);
  });

  it('null price still renders the rest', () => {
    const out = render({ ...base, price: null, inputSchema: { a: 1 } });
    expect(out).toContain('Pricing');
    expect(out).toContain('Not available.');
    expect(out).toContain('Input Schema');
  });

  it('input with null param groups', () => {
    const out = render({
      ...base,
      price: { type: 'PER_CALL', amount: { type: 'PER_CALL', amount: '0.01', currency: 'USD' } },
      input: { pathParams: null, queryParams: { q: { type: 'string' } }, body: null },
    });
    expect(out).toContain('Query Params');
  });
});

// The live `monid inspect -p hunterio -e /email-finder -j` record (2026-12-01).
// Its Input schema is long: before this order, Notes started at line 71 of
// the human output, below what an agent sees through `inspect | head -50`.
const HUNTER_EMAIL_FINDER = {
  "provider": "hunterio",
  "providerName": "Hunter",
  "endpoint": "/email-finder",
  "description": "Find the most likely email address from a person's name and their company.",
  "summary": "Resolve a person (first/last or full name, or a LinkedIn handle) at a company (domain or name) into their most likely email address. Returns the address with a 0-100 confidence score, job title, company, LinkedIn/Twitter handles, phone number when known, public source URLs (up to 20), and an automatic deliverability verification (valid / accept_all / unknown). Supports a max_duration knob (3-20s) to trade latency for accuracy. The embedded verification block is the vendor's last check, so its date can be older than this request and its accept_all flag can differ from /email-verifier or another vendor's verdict: keep each verdict with its source and date. A no-find returns email: null and costs nothing. Suited for contact discovery, outreach list building, and completing a known person into a reachable address.",
  "method": "GET",
  "input": {
    "queryParams": {
      "$schema": "https://json-schema.org/draft/2020-12/schema",
      "type": "object",
      "properties": {
        "domain": {
          "type": "string",
          "minLength": 1,
          "description": "Domain name, e.g. 'stripe.com'. Preferred over company — it skips the name-to-domain conversion."
        },
        "company": {
          "type": "string",
          "minLength": 3,
          "description": "Company name, e.g. 'Stripe'. When both company and domain are given, domain wins."
        },
        "linkedin_handle": {
          "description": "LinkedIn profile handle of the person. When given, the name fields are optional.",
          "type": "string",
          "minLength": 1
        },
        "first_name": {
          "type": "string",
          "minLength": 1
        },
        "last_name": {
          "type": "string",
          "minLength": 1
        },
        "full_name": {
          "description": "The person's full name. first_name + last_name gives better results when available.",
          "type": "string",
          "minLength": 1
        },
        "max_duration": {
          "description": "Max seconds upstream may spend refining the result (3-20, default 10). Longer is more accurate.",
          "type": "integer",
          "minimum": 3,
          "maximum": 20
        }
      },
      "description": "Identify the company (domain, company, or linkedin_handle) and the person (first_name + last_name, or full_name — optional with linkedin_handle)."
    }
  },
  "price": {
    "type": "PER_RESULT",
    "amount": {
      "value": 0.0245,
      "currency": "USD"
    },
    "notes": [
      "Charged only when an address is found."
    ]
  },
  "docUrl": "https://hunter.io/api-documentation/v2#email-finder",
  "notes": [
    "An address with `source_type: generated` and empty `sources` is inferred from the domain's address pattern, not found published. It can score in the high 90s with `verification.status: valid` and still be wrong."
  ],
  "tags": [
    "no-markup"
  ],
  "categories": [
    "hunterio",
    "people-enrichment"
  ],
  "metrics": {
    "status": "healthy",
    "runTimeMs": {
      "p50": 2671,
      "p95": 11971
    }
  },
  "hints": {
    "find other endpoints": "monid discover -q '<QUERY>'",
    "run this endpoint": "monid run -p hunterio -e /email-finder -i '<BODY>' --query '<QUERY_PARAMS>' --path '<PATH_PARAMS>'",
    "list every address on the company's domain": "monid run -p hunterio -e /domain-search -i '<BODY>' --query '<QUERY_PARAMS>' --path '<PATH_PARAMS>'  # pass the domain to enumerate all published addresses"
  }
} as unknown as InspectResponse;

describe('formatInspectResult section order', () => {
  it('prints Notes and Hints right before Input, everything else in place', () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => {
      lines.push(a.join(' '));
    };
    try {
      formatInspectResult(HUNTER_EMAIL_FINDER);
    } finally {
      console.log = orig;
    }
    const headings = lines
      .map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''))
      .filter((l) => /^[A-Z][A-Za-z ]*$/.test(l));
    expect(headings).toEqual([
      'Provider',
      'Endpoint',
      'Description',
      'Summary',
      'Pricing',
      'Health',
      'Notes',
      'Hints',
      'Input',
      'Documentation',
    ]);
  });
});
