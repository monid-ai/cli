import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { needsProxyRestart, nodeSupportError, supportsEnvProxyFlag } from '../../src/utils/node-support.js';

describe('nodeSupportError', () => {
  it('explains an unsupported Node instead of a bare SyntaxError', () => {
    expect(nodeSupportError('18.20.8')).toContain('needs Node.js 20 or newer');
    expect(nodeSupportError('v16.0.0')).toContain('16.0.0');
  });
  it('accepts Node 20+', () => {
    for (const v of ['20.0.0', '22.21.0', '24.1.0', 'v26.0.0']) expect(nodeSupportError(v)).toBe('');
  });
});

describe('needsProxyRestart', () => {
  const proxy = { HTTPS_PROXY: 'http://proxy:3128' };
  it('restarts with NODE_USE_ENV_PROXY=1 where Node reads it but cannot enable it in-process', () => {
    expect(needsProxyRestart('22.21.0', proxy, false)).toBe(true);
    expect(needsProxyRestart('24.5.0', { http_proxy: 'http://p' }, false)).toBe(true);
  });
  it('does not restart when not needed or not possible', () => {
    expect(needsProxyRestart('24.14.0', proxy, true)).toBe(false); // configured in-process
    expect(needsProxyRestart('22.21.0', {}, false)).toBe(false); // no proxy
    expect(needsProxyRestart('22.21.0', { ...proxy, NODE_USE_ENV_PROXY: '1' }, false)).toBe(false);
    expect(needsProxyRestart('22.21.0', { ...proxy, NODE_USE_ENV_PROXY: '0' }, false)).toBe(false); // opted out
    expect(needsProxyRestart('22.20.0', proxy, false)).toBe(false); // flag unknown there
    expect(needsProxyRestart('20.19.0', proxy, false)).toBe(false);
    expect(needsProxyRestart('23.11.0', proxy, false)).toBe(false);
  });
  it('knows which Node versions read NODE_USE_ENV_PROXY', () => {
    expect(supportsEnvProxyFlag('22.21.0')).toBe(true);
    expect(supportsEnvProxyFlag('24.0.0')).toBe(true);
    expect(supportsEnvProxyFlag('23.5.0')).toBe(false);
  });
});

describe('launcher source', () => {
  // The launcher must parse on the old Node it warns about: no RegExp `v`.
  it('keeps the bin free of modern-only regex flags', () => {
    for (const f of ['../../src/bin.ts', '../../src/utils/node-support.ts']) {
      const src = readFileSync(new URL(f, import.meta.url), 'utf8');
      expect(src).not.toMatch(/\/[dgimsuy]*v[dgimsuy]*[;,)]/);
    }
  });
});
