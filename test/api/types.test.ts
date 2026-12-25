import { describe, it, expect } from 'bun:test';
import { isTerminalRunStatus, runOutcome, type RunOutcome, type RunStatus } from '../../src/api/types.js';

describe('isTerminalRunStatus', () => {
  // The server's terminal set. `--wait` must stop on every one of these;
  // missing one means polling until the client-side timeout.
  it.each(['COMPLETED', 'FAILED', 'BLOCKED', 'STOPPED', 'TIMED_OUT'] as RunStatus[])(
    'stops polling on %s',
    (status) => {
      expect(isTerminalRunStatus(status)).toBe(true);
    },
  );

  it.each(['READY', 'RUNNING', 'STOPPING'] as RunStatus[])(
    'keeps polling on %s',
    (status) => {
      expect(isTerminalRunStatus(status)).toBe(false);
    },
  );

  it('does not recognise the misspelled TIME_OUT (the server never sends it)', () => {
    expect(isTerminalRunStatus('TIME_OUT' as RunStatus)).toBe(false);
  });
});

describe('runOutcome', () => {
  // Every RunStatus, with no provider answer.
  const byStatus: Record<RunStatus, RunOutcome> = {
    READY: 'PENDING',
    RUNNING: 'PENDING',
    STOPPING: 'PENDING',
    COMPLETED: 'SUCCEEDED',
    FAILED: 'FAILED',
    BLOCKED: 'FAILED',
    STOPPED: 'FAILED',
    TIMED_OUT: 'FAILED',
  };

  for (const [status, outcome] of Object.entries(byStatus) as [RunStatus, RunOutcome][]) {
    it(`a ${status} run is ${outcome}`, () => {
      expect(runOutcome({ status })).toBe(outcome);
      // The API sends `{}` for a finished run the provider never answered.
      expect(runOutcome({ status, providerResponse: {} })).toBe(outcome);
    });
  }

  it.each([
    ['200', { httpStatus: 200 }, 'SUCCEEDED'],
    ['302', { httpStatus: 302 }, 'SUCCEEDED'],
    ['399', { httpStatus: 399 }, 'SUCCEEDED'],
    ['400', { httpStatus: 400 }, 'FAILED'],
    ['404', { httpStatus: 404 }, 'FAILED'],
    ['503', { httpStatus: 503 }, 'FAILED'],
    ['503 with an error body', { httpStatus: 503, error: { message: 'down' } }, 'FAILED'],
    ['200 with an error body', { httpStatus: 200, error: { message: 'no credits' } }, 'FAILED'],
    ['an error body and no httpStatus', { error: { message: 'no credits' } }, 'FAILED'],
    ['a null error', { httpStatus: 200, error: null }, 'SUCCEEDED'],
  ] as [string, { httpStatus?: number; error?: unknown }, RunOutcome][])(
    'COMPLETED with %s',
    (_name, providerResponse, outcome) => {
      expect(runOutcome({ status: 'COMPLETED', providerResponse })).toBe(outcome);
    },
  );

  it('a provider 2xx does not make a run that did not complete a success', () => {
    expect(runOutcome({ status: 'STOPPED', providerResponse: { httpStatus: 200 } })).toBe('FAILED');
    expect(runOutcome({ status: 'RUNNING', providerResponse: { httpStatus: 503 } })).toBe('PENDING');
  });

  it("uses the API's own outcome when it sent one", () => {
    expect(runOutcome({ status: 'COMPLETED', outcome: 'FAILED', providerResponse: { httpStatus: 200 } })).toBe('FAILED');
    expect(runOutcome({ status: 'COMPLETED', outcome: 'SUCCEEDED', providerResponse: { httpStatus: 503 } })).toBe('SUCCEEDED');
  });
});
