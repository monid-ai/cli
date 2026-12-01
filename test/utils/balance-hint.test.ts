import { describe, it, expect } from 'bun:test';
import { fetchZeroBalanceNote, zeroBalanceNote } from '../../src/utils/balance-hint.js';
import { MonidError } from '../../src/utils/error.js';

const usd = (value: number) => ({ balance: { value, currency: 'USD' } });

describe('zeroBalanceNote', () => {
  it('says discover/inspect are free and runs blocked at $0, with the top-up path', () => {
    const note = zeroBalanceNote({
      ...usd(0),
      topup: { dashboard: 'https://app.example/wallet', stripe: '/v1/wallet/topup/sessions' },
    });
    expect(note).toContain('$0.00');
    expect(note).toContain('blocked');
    expect(note).toContain('https://app.example/wallet');
    expect(note).toContain('monid topup -a <AMOUNT>');
  });

  it('omits the topup command for a key that cannot create checkout sessions', () => {
    const note = zeroBalanceNote({ ...usd(0), topup: { dashboard: 'https://app.example/wallet' } });
    expect(note).toContain('https://app.example/wallet');
    expect(note).not.toContain('monid topup');
  });

  it('treats a negative balance as empty and a positive one as nothing to say', () => {
    expect(zeroBalanceNote(usd(-1))).toBeDefined();
    expect(zeroBalanceNote(usd(2.5))).toBeUndefined();
  });
});

describe('fetchZeroBalanceNote', () => {
  it('returns the note for an empty wallet', async () => {
    expect(await fetchZeroBalanceNote({ getBalance: async () => usd(0) })).toContain('blocked');
  });

  it('returns undefined when the balance read fails', async () => {
    const api = { getBalance: async () => { throw new MonidError('FORBIDDEN', 'no wallet:read'); } };
    expect(await fetchZeroBalanceNote(api)).toBeUndefined();
  });
});
