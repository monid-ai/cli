import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { handleError, MonidError, withRunContext } from '../../src/utils/error.js';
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
    expect(out.error).toEqual({ code: 'RATE_LIMITED', message: 'Rate limited on tinyfish /search. Retry after 37s.' });
  });

  it('falls back to the old rate-limit text without a label or Retry-After', () => {
    handleError(new MonidError('RATE_LIMITED', 'HTTP 429', 429), true);
    const out = JSON.parse(logSpy.mock.calls[0][0] as string);
    expect(out.error.message).toBe('Rate limited. Please try again later.');
  });
});

import { misplacedInputHint, invalidBodyJsonMessage } from '../../src/utils/error.js';

describe('misplacedInputHint', () => {
  const none = { body: false, query: false, path: false };
  it('names --query for a missing queryParams field', () => {
    expect(misplacedInputHint('queryParams.q: expected string, received undefined', { ...none, body: true })).toContain("--query '{\"q\": ...}'");
  });
  it('names --path and -i for the other slots', () => {
    expect(misplacedInputHint('pathParams.id required', none)).toContain('--path');
    expect(misplacedInputHint('body.url required', none)).toContain("-i '");
  });
  it('builds a nested example for a dotted field', () => {
    expect(misplacedInputHint('body.address.city required', none)).toContain(`-i '{"address": {"city": ...}}'`);
  });
  it('is empty when the flag was passed or the message names no slot', () => {
    expect(misplacedInputHint('queryParams.q required', { ...none, query: true })).toBe('');
    expect(misplacedInputHint('something else', none)).toBe('');
  });
});

describe('invalidBodyJsonMessage', () => {
  it('points an existing file at -f', () => {
    expect(invalidBodyJsonMessage('in.json', true)).toContain('-f in.json');
  });
  it('quotes a file name the shell would split', () => {
    expect(invalidBodyJsonMessage('request body.json', true)).toContain("-f 'request body.json'");
    expect(invalidBodyJsonMessage("it's.json", true)).toContain("-f 'it'\\''s.json'");
  });
  it('leaves malformed inline JSON alone', () => {
    expect(invalidBodyJsonMessage('{bad', false)).not.toContain('-f');
  });
});
