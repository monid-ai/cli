import { afterEach, describe, it, expect } from 'bun:test';
import {
  getSessionId,
  sessionIdProblem,
  setSessionId,
  SESSION_ID_ENV,
  SESSION_ID_MAX_LENGTH,
} from '../../src/utils/agent-session.js';

const saved = process.env[SESSION_ID_ENV];
afterEach(() => {
  setSessionId(undefined);
  if (saved === undefined) delete process.env[SESSION_ID_ENV];
  else process.env[SESSION_ID_ENV] = saved;
});

describe('agent session ID', () => {
  it('is undefined when neither the flag nor the env var is set', () => {
    delete process.env[SESSION_ID_ENV];
    expect(getSessionId()).toBeUndefined();
  });

  it('reads MONID_SESSION_ID', () => {
    process.env[SESSION_ID_ENV] = ' envId12 ';
    expect(getSessionId()).toBe('envId12');
  });

  it('prefers the --session-id flag over the env var', () => {
    process.env[SESSION_ID_ENV] = 'envId12';
    setSessionId('flagId34');
    expect(getSessionId()).toBe('flagId34');
  });

  it('ignores an unusable env value instead of failing', () => {
    process.env[SESSION_ID_ENV] = 'bad\u00e9';
    expect(getSessionId()).toBeUndefined();
  });

  it('validates values', () => {
    expect(sessionIdProblem('l4FIOxqM')).toBeUndefined();
    expect(sessionIdProblem('   ')).toContain('empty');
    expect(sessionIdProblem('x'.repeat(SESSION_ID_MAX_LENGTH + 1))).toContain('at most');
    expect(sessionIdProblem('caf\u00e9')).toContain('printable ASCII');
  });
});
