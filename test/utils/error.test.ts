import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleError, misplacedInputHint, MonidError, withRunContext } from '../../src/utils/error.js';
import { PollTimeoutError } from '../../src/utils/poll.js';

describe('handleError', () => {
  let exitSpy: ReturnType<typeof spyOn>;
  let errSpy: ReturnType<typeof spyOn>;
  let logSpy: ReturnType<typeof spyOn>;
  // Bun does not clear the code on `= undefined`; keep a number to restore.
  const originalExitCode = process.exitCode ?? 0;

  beforeEach(() => {
    exitSpy = spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    errSpy = spyOn(console, 'error').mockImplementation(() => {});
    logSpy = spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = 0;
  });

  afterEach(() => {
    exitSpy.mockRestore();
    errSpy.mockRestore();
    logSpy.mockRestore();
    process.exitCode = originalExitCode;
  });

  it('sets a failing exit code without calling process.exit (text mode)', () => {
    handleError(new Error('boom'));
    expect(exitSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(errSpy).toHaveBeenCalled();
  });

  it('sets a failing exit code without calling process.exit (json mode)', () => {
    handleError(new MonidError('X', 'bad', 500), true);
    expect(exitSpy).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    const out = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(out.error.code).toBe('X');
  });

  it('names the run and its last status on a --wait timeout (json)', () => {
    const err = withRunContext(new PollTimeoutError(30_000, { status: 'RUNNING' }), {
      runId: 'run_abc',
      status: 'RUNNING',
    });
    handleError(err, true);
    const out = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(out.error.code).toBe('POLL_TIMEOUT');
    expect(out.error.message).toContain('Polling timed out after 30s');
    expect(out.error.runId).toBe('run_abc');
    expect(out.error.status).toBe('RUNNING');
  });

  it('names the run and how to resume it on a --wait timeout (text)', () => {
    const err = withRunContext(new PollTimeoutError(30_000, { status: 'RUNNING' }), {
      runId: 'run_abc',
      status: 'RUNNING',
    });
    handleError(err);
    const text = errSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('Run ID: run_abc (status: RUNNING)');
    expect(text).toContain('monid runs get -r run_abc');
  });

  it('does not overwrite a run id an error already carries', () => {
    const err = withRunContext(new MonidError('X', 'bad', 500, { runId: 'run_1' }), { runId: 'run_2' });
    expect(err.runId).toBe('run_1');
  });

  it('leaves errors without a run unchanged (json)', () => {
    handleError(new MonidError('NOT_FOUND', 'HTTP 404', 404), true);
    const out = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(out.error).toEqual({ code: 'NOT_FOUND', message: 'Not found: HTTP 404' });
  });

  it('does not say the run keeps going once it is terminal', () => {
    const err = withRunContext(new Error('EACCES: permission denied, open out.json'), {
      runId: 'run_done',
      status: 'COMPLETED',
    });
    handleError(err);
    const text = errSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('Run ID: run_done (status: COMPLETED)');
    expect(text).not.toContain('keeps going');
    expect(text).toContain('monid runs get -r run_done');
  });

  it('names what was rate limited and how long to wait', () => {
    handleError(new MonidError('RATE_LIMITED', 'Rate limited. Retry after 37s.', 429, { retryAfterSec: 37, limitedOn: 'tinyfish /search' }), true);
    const out = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(out.error).toEqual({
      code: 'RATE_LIMITED',
      message: 'Rate limited on tinyfish /search. Retry after 37s.',
      retryAfterSeconds: 37,
      rateLimit: { on: 'tinyfish /search' },
    });
  });

  it('keeps Retry-After, the limit headers and the run id in --json', () => {
    handleError(
      new MonidError('RATE_LIMITED', 'HTTP 429', 429, {
        runId: 'run_live',
        status: 'RUNNING',
        retryAfterSec: 12,
        limitedOn: 'GET /v1/runs/run_live',
        rateLimit: { limit: 60, remaining: 0, reset: 12 },
      }),
      true,
    );
    const out = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(out.error.runId).toBe('run_live');
    expect(out.error.retryAfterSeconds).toBe(12);
    expect(out.error.rateLimit).toEqual({ on: 'GET /v1/runs/run_live', limit: 60, remaining: 0, reset: 12 });
    expect(out.error.limitedOn).toBeUndefined();
  });

  it('keeps retryAfterSeconds but no rateLimit on other errors (503 while provisioning)', () => {
    handleError(new MonidError('SERVICE_UNAVAILABLE', 'Workspace is provisioning', 503, { retryAfterSec: 2, limitedOn: 'discover' }), true);
    const out = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(out.error.retryAfterSeconds).toBe(2);
    expect(out.error.rateLimit).toBeUndefined();
  });

  it('falls back to the old rate-limit text without a label or Retry-After', () => {
    handleError(new MonidError('RATE_LIMITED', 'HTTP 429', 429), true);
    const out = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(out.error.message).toBe('Rate limited. Please try again later.');
    expect(out.error.retryAfterSeconds).toBeUndefined();
    expect(out.error.rateLimit).toBeUndefined();
  });

  it("shows the 'monid keys add' tip when the API says UNAUTHENTICATED", () => {
    handleError(new MonidError('UNAUTHENTICATED', 'Invalid API key', 401));
    const text = errSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain("monid keys add");
  });

  it('prints the error hints under the message (text) and in --json', () => {
    const err = new MonidError('NOT_FOUND', "Endpoint '/serch' not found for provider 'tinyfish'", 404, {
      hints: { 'find the right endpoint': "monid discover -q 'tinyfish /serch'" },
    });
    handleError(err);
    const text = errSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
    expect(text).toContain('Hints');
    expect(text).toContain("monid discover -q 'tinyfish /serch'");

    handleError(err, true);
    const out = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(out.error.hints).toEqual({
      'find the right endpoint': "monid discover -q 'tinyfish /serch'",
    });
  });

  it('a 402 names ONE top-up action: the API hint, once', () => {
    const withHint = new MonidError('WALLET_INSUFFICIENT_FUNDS', 'Not enough wallet balance.', 402, {
      hints: { 'top up the wallet': 'To top up, run monid topup -a <amount>.' },
    });
    handleError(withHint);
    const text = errSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
    expect(text.match(/monid topup/g)?.length).toBe(1);
    expect(text).not.toContain('app.monid.ai/wallet');
  });

  it('--save writes the error hints into the saved { error } file too', () => {
    const dir = mkdtempSync(join(tmpdir(), 'monid-save-'));
    const path = join(dir, 'run.json');
    try {
      const hints = { 'find the right endpoint': "monid discover -q 'tinyfish /serch'" };
      handleError(new MonidError('NOT_FOUND', 'Endpoint not found', 404, { hints }), false, path);
      expect(JSON.parse(readFileSync(path, 'utf-8')).error.hints).toEqual(hints);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('misplacedInputHint', () => {
  const none = { body: false, query: false, path: false };
  it('names --query and --query-file for a missing queryParams field', () => {
    expect(misplacedInputHint('queryParams.q: expected string, received undefined', { ...none, body: true }))
      .toContain(`--query '{"q": ...}' (or --query-file)`);
  });
  it('names --path and -i for the other slots', () => {
    expect(misplacedInputHint('pathParams.id required', none)).toContain('--path');
    expect(misplacedInputHint('body.url required', none)).toContain("-i '");
  });
  it('reads only a root slot, not a body field named like one', () => {
    expect(misplacedInputHint('body.queryParams.q: expected string, received undefined', { ...none, body: true })).toBe('');
  });
  it('builds a nested example for a dotted field', () => {
    expect(misplacedInputHint('body.address.city required', none)).toContain(`-i '{"address": {"city": ...}}'`);
  });
  it('is empty when that input was passed or the message names no slot', () => {
    expect(misplacedInputHint('queryParams.q required', { ...none, query: true })).toBe('');
    expect(misplacedInputHint('something else', none)).toBe('');
  });
});

import { friendlyMessage } from '../../src/utils/error.js';

describe('friendlyMessage for a 403', () => {
  it('names where to get a key that has the missing scope', () => {
    const err = new MonidError('INSUFFICIENT_SCOPE', 'This credential lacks the "usage:read" scope', 403);
    const msg = friendlyMessage(err);
    expect(msg).toContain('lacks the "usage:read" scope');
    expect(msg).toContain('/access/api-keys');
    expect(msg).toContain('monid keys add');
    // keys add activates only the first stored key, so name the switch too.
    expect(msg).toContain('monid keys activate -l <label>');
  });

  it('leaves other 403s as they were', () => {
    const err = new MonidError('FORBIDDEN', 'Workspace suspended', 403);
    expect(friendlyMessage(err)).toBe('Access denied: Workspace suspended');
  });
});
