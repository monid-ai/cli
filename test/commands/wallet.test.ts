import { describe, it, expect, afterEach } from 'bun:test';
import { MonidAPI } from '../../src/api/client.js';
import { normalizeRedeemCode } from '../../src/commands/wallet/promo-codes/redeem.js';
import { promoCodeLabel, withSignupCreditNote, formatPromoCodesList, SIGNUP_CREDIT_LIST_NOTE } from '../../src/output/format.js';
import { friendlyMessage } from '../../src/utils/error.js';
import { MonidError } from '../../src/utils/error.js';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const api = new MonidAPI({ apiKey: 'test-key', baseUrl: 'https://api.example.test' });

/** Record the next request and answer it with `body` / `status`. */
function capture(body: unknown, status = 200) {
  const seen: { url: string; method?: string; body?: unknown }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    seen.push({
      url,
      method: init?.method,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return seen;
}

describe('wallet promo codes', () => {
  it('lists redeemed codes from GET /v1/wallet/promo-codes with limit and cursor', async () => {
    const seen = capture({ items: [], cursor: undefined });
    await api.listPromoCodes(5, 'abc');
    expect(seen[0]?.method).toBe('GET');
    expect(seen[0]?.url).toBe('https://api.example.test/v1/wallet/promo-codes?limit=5&cursor=abc');
  });

  it('redeems with POST /v1/wallet/promo-codes/redeem { code }', async () => {
    const seen = capture({ amount: 1, currency: 'USD', balance: { value: 1, currency: 'USD' } });
    const out = await api.redeemPromoCode('MONID-SIGNUP');
    expect(seen[0]).toEqual({
      url: 'https://api.example.test/v1/wallet/promo-codes/redeem',
      method: 'POST',
      body: { code: 'MONID-SIGNUP' },
    });
    expect(out.amount).toBe(1);
  });

  it("surfaces the server's message on an already-redeemed code", async () => {
    // The API's real error envelope: { code: <http>, message, errorCode }
    // (errorCode from the ApiErrorCode registry). The client surfaces the
    // message and HTTP status; mapping `errorCode` onto MonidError.code is a
    // separate change (today it reads the non-existent `error.code`).
    capture(
      {
        code: 409,
        message: 'Promo code already redeemed by this workspace.',
        errorCode: 'PROMO_CODE_REDEEMED_BY_WORKSPACE',
      },
      409,
    );
    const err = await api.redeemPromoCode('MONID-SIGNUP').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(MonidError);
    expect((err as MonidError).statusCode).toBe(409);
    expect((err as MonidError).message).toBe('Promo code already redeemed by this workspace.');
  });

  it('normalizes the code like the server and rejects empty or long codes', () => {
    expect(normalizeRedeemCode(' monid-signup ')).toBe('MONID-SIGNUP');
    expect(() => normalizeRedeemCode('   ')).toThrow('Promo code cannot be empty.');
    expect(() => normalizeRedeemCode('x'.repeat(65))).toThrow('too long');
  });

  it('labels the signup credit by name', () => {
    expect(promoCodeLabel('signup_credit', 'MONID-SIGNUP')).toBe('Signup credit (MONID-SIGNUP)');
    expect(promoCodeLabel('promo', 'WELCOME10')).toBe('WELCOME10');
  });

  it('does not claim "no signup credit" when the list is empty', () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(' '));
    try {
      formatPromoCodesList({ items: [] });
    } finally {
      console.log = orig;
    }
    const out = lines.join('\n');
    expect(out).not.toContain('no signup credit either');
    expect(out).toContain('MONID-SIGNUP');
    expect(out).toContain('already redeemed');
  });

  it('adds a note to the JSON list only when no signup credit is listed', () => {
    const out = withSignupCreditNote({ items: [] }) as { notes?: string[] };
    expect(out.notes).toEqual([SIGNUP_CREDIT_LIST_NOTE]);
    const item = { code: 'MONID-SIGNUP', kind: 'signup_credit' as const, amount: 1, currency: 'USD', redeemedAt: '2026-01-01T00:00:00.000Z' };
    expect(withSignupCreditNote({ items: [item] })).toEqual({ items: [item] });
  });

  it('explains an already-redeemed 409 so it is not read as a contradiction with the list', () => {
    const err = new MonidError(
      'PROMO_CODE_REDEEMED_BY_WORKSPACE',
      'Promo code already redeemed by this workspace.',
      409,
    );
    const msg = friendlyMessage(err);
    expect(msg).toContain('Promo code already redeemed by this workspace.');
    expect(msg).toContain('already granted');
    expect(msg).toContain('may not show it');
    expect(friendlyMessage(new MonidError('HTTP_409', 'Conflict', 409))).toBe('Conflict');
  });
});
