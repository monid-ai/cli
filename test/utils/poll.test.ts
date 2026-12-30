import { describe, it, expect } from 'bun:test';
import { pollUntilDone, PollTimeoutError, waitUntilDone, waitSecondsUntil } from '../../src/utils/poll.js';

describe('pollUntilDone', () => {
  it('returns immediately if first result is done', async () => {
    let calls = 0;
    const result = await pollUntilDone(
      async () => {
        calls++;
        return { status: 'COMPLETED', value: 42 };
      },
      (r) => r.status === 'COMPLETED',
    );

    expect(calls).toBe(1);
    expect(result.value).toBe(42);
  });

  it('polls until done condition is met', async () => {
    let calls = 0;
    const result = await pollUntilDone(
      async () => {
        calls++;
        return {
          status: calls >= 3 ? 'COMPLETED' : 'RUNNING',
          value: calls,
        };
      },
      (r) => r.status === 'COMPLETED',
      30_000,
    );

    expect(calls).toBe(3);
    expect(result.value).toBe(3);
  });

  it('throws on timeout', async () => {
    const fn = async () => ({ status: 'RUNNING' });
    await expect(
      pollUntilDone(fn, (r) => r.status === 'COMPLETED', 100),
    ).rejects.toThrow('Polling timed out');
  });

  it('timeout error carries the last result seen', async () => {
    const err = await pollUntilDone(
      async () => ({ status: 'RUNNING' }),
      (r) => r.status === 'COMPLETED',
      100,
    ).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(PollTimeoutError);
    expect((err as PollTimeoutError<{ status: string }>).lastResult.status).toBe('RUNNING');
    expect((err as Error).message).toBe('Polling timed out after 0s');
  });
  it('does not sleep past the deadline, and checks once more at it', async () => {
    let calls = 0;
    const fn = async () => { calls++; return { status: 'RUNNING' }; };
    const start = Date.now();
    const err = await pollUntilDone(fn, (r) => r.status === 'COMPLETED', 100)
      .then(() => null, (e: unknown) => e);
    // Before: a full 1 s backoff, then one more request after the deadline.
    expect(Date.now() - start).toBeLessThan(500);
    expect(err).toBeInstanceOf(PollTimeoutError);
    expect((err as PollTimeoutError<{ status: string }>).lastResult.status).toBe('RUNNING');
    expect(calls).toBe(2);
  });

  it('reports a run that finished just before the deadline', async () => {
    let calls = 0;
    const result = await pollUntilDone(
      async () => ({ status: ++calls >= 2 ? 'COMPLETED' : 'RUNNING' }),
      (r) => r.status === 'COMPLETED',
      100,
    );
    expect(result.status).toBe('COMPLETED');
  });

});

describe('waitUntilDone', () => {
  const isDone = (r: { status: string }) => r.status === 'COMPLETED';

  it('returns the first answer when it is already terminal, with no request', async () => {
    let calls = 0;
    const r = await waitUntilDone(
      async () => { calls++; return { result: { status: 'RUNNING' }, tookMs: 0 }; },
      isDone,
      Date.now() + 5_000,
      { result: { status: 'COMPLETED' }, tookMs: 0 },
    );
    expect(r.status).toBe('COMPLETED');
    expect(calls).toBe(0);
  });

  it('asks again at once after an answer held for the whole applied wait', async () => {
    const at: number[] = [];
    const t0 = Date.now();
    const r = await waitUntilDone(
      async () => {
        at.push(Date.now() - t0);
        return at.length < 3
          ? { result: { status: 'RUNNING' }, preferenceApplied: 1, tookMs: 1000 }
          : { result: { status: 'COMPLETED' }, preferenceApplied: 1, tookMs: 5 };
      },
      isDone,
      Date.now() + 60_000,
    );
    expect(r.status).toBe('COMPLETED');
    expect(at[2]).toBeLessThan(200);
  });

  it('backs off like polling after an early answer or without Preference-Applied', async () => {
    for (const preferenceApplied of [undefined, 0, 30]) {
      const at: number[] = [];
      const t0 = Date.now();
      await waitUntilDone(
        async () => {
          at.push(Date.now() - t0);
          return { result: { status: at.length < 2 ? 'RUNNING' : 'COMPLETED' }, preferenceApplied, tookMs: 5 };
        },
        isDone,
        Date.now() + 60_000,
      );
      expect(at[1] - at[0]).toBeGreaterThanOrEqual(900);
    }
  });

  it('throws PollTimeoutError with the last run at the deadline', async () => {
    const err = await waitUntilDone(
      async () => ({ result: { status: 'RUNNING' }, tookMs: 0 }),
      isDone,
      Date.now() + 300,
    ).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(PollTimeoutError);
    expect((err as PollTimeoutError<{ status: string }>).lastResult.status).toBe('RUNNING');
  });

  it('waitSecondsUntil rounds the time left, never below 0', () => {
    expect(waitSecondsUntil(10_000, 0)).toBe(10);
    expect(waitSecondsUntil(10_000, 1)).toBe(10);
    expect(waitSecondsUntil(10_000, 9_700)).toBe(0);
    expect(waitSecondsUntil(10_000, 20_000)).toBe(0);
  });
});
