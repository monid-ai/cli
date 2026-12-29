import { afterEach, describe, expect, it } from 'bun:test';
import type { LoginDeps, PendingLogin } from '../../src/api/device-login.js';
import { runLogin, serverKeyLabel } from '../../src/commands/login.js';

type Reply = { status?: number; body: unknown } | 'drop';
const TOKEN = 'user-token';
let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

/** A login server plus the two API routes login uses, on localhost. */
function setup(polls: Reply[], opts: { workspaces?: string[]; taken?: boolean } = {}) {
  const seen: { path: string; auth: string | null; workspace: string | null; body: string }[] = [];
  let pollCount = 0;
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const base = `http://localhost:${server!.port}`;
      seen.push({
        path,
        auth: req.headers.get('authorization'),
        workspace: req.headers.get('x-workspace-id'),
        body: await req.text(),
      });
      if (path === '/.well-known/oauth-authorization-server')
        return Response.json({ device_authorization_endpoint: `${base}/device`, token_endpoint: `${base}/token`, revocation_endpoint: `${base}/revoke` });
      if (path === '/device')
        return Response.json({ device_code: 'SECRET', user_code: 'ABCD-EFGH', verification_uri: `${base}/go`, expires_in: 600, interval: 5 });
      if (path === '/token') {
        const r = polls[Math.min(pollCount++, polls.length - 1)] as Exclude<Reply, 'drop'>;
        return Response.json(r.body, { status: r.status ?? 200 });
      }
      if (path === '/v1/auth/workspaces')
        return Response.json({ workspaces: (opts.workspaces ?? ['org_1']).map((workspaceId) => ({ workspaceId, slug: null })) });
      if (path === '/v1/api-keys')
        return Response.json({ apiKey: 'monid_test_abc123', workspaceId: 'org_1' }, { status: 201 });
      return Response.json({});
    },
  });
  let clock = 0;
  const sleeps: number[] = [];
  let tokenCalls = 0;
  const deps: LoginDeps = {
    now: () => clock,
    sleep: async (ms) => void (sleeps.push(ms), (clock += ms)),
    fetch: (url, init) => {
      if (String(url).endsWith('/token') && polls[tokenCalls++] === 'drop') {
        pollCount++;
        return Promise.reject(new TypeError('fetch failed'));
      }
      return fetch(url, init);
    },
  };
  const keys: Record<string, string> = {};
  let active = '';
  let pending: PendingLogin | undefined;
  const store = {
    hasKey: (l: string) => !!opts.taken || l in keys,
    addKey: (l: string, k: string) => void (keys[l] = k),
    activateKey: (l: string) => void (active = l),
    getPendingLogin: () => pending,
    setPendingLogin: (p: PendingLogin | undefined) => void (pending = p),
  };
  const login = (extra = {}) =>
    runLogin({ label: 'main', apiBaseUrl: `http://localhost:${server!.port}`, clientId: 'cid', ...extra }, store, () => {}, deps);
  return { login, seen, sleeps, keys, active: () => active, pending: () => pending };
}
const wait: Reply = { status: 400, body: { error: 'authorization_pending' } };
const ok: Reply = { body: { access_token: TOKEN } };

describe('monid login', () => {
  it('waits for approval, then saves and activates a key', async () => {
    const h = setup([wait, wait, ok]);
    const r = await h.login();
    expect(r).toMatchObject({ status: 'LOGGED_IN', label: 'main', workspaceId: 'org_1' });
    expect(h.keys).toEqual({ main: 'monid_test_abc123' });
    expect(h.active()).toBe('main');
    expect(JSON.stringify(r)).not.toContain('abc123');
    const create = h.seen.find((s) => s.path === '/v1/api-keys')!;
    expect(create).toMatchObject({ auth: `Bearer ${TOKEN}`, workspace: 'org_1' });
    expect(h.seen.at(-1)!.path).toBe('/revoke');
  });

  it('slows down when told to, and after a dropped or failed poll', async () => {
    const h = setup([{ status: 400, body: { error: 'slow_down' } }, 'drop', { status: 502, body: {} }, ok]);
    await h.login();
    expect(h.sleeps).toEqual([5000, 10000, 15000, 20000]);
  });

  it('stops when the person declines, and saves nothing', async () => {
    const h = setup([{ status: 400, body: { error: 'access_denied' } }]);
    await expect(h.login()).rejects.toMatchObject({ code: 'LOGIN_DENIED' });
    expect(h.keys).toEqual({});
  });

  it('gives up when the code runs out', async () => {
    const h = setup([wait]);
    await expect(h.login()).rejects.toMatchObject({ code: 'LOGIN_EXPIRED' });
    expect(h.sleeps.reduce((a, b) => a + b)).toBeLessThanOrEqual(605_000);
  });

  it('--no-wait returns the link without the secret, and --resume finishes', async () => {
    const h = setup([ok]);
    const p = await h.login({ wait: false });
    expect(p).toMatchObject({ status: 'PENDING', code: 'ABCD-EFGH' });
    expect(JSON.stringify(p)).not.toContain('SECRET');
    expect(h.seen.some((s) => s.path === '/token')).toBe(false);
    await h.login({ resume: true });
    expect(h.keys.main).toBeDefined();
    expect(h.pending()).toBeUndefined();
  });

  it('refuses a used label before asking anyone to approve', async () => {
    const h = setup([ok], { taken: true });
    await expect(h.login()).rejects.toThrow('already exists');
    expect(h.seen).toEqual([]);
  });

  it('leaves the workspace to the approval page when there are several', async () => {
    const h = setup([ok], { workspaces: ['org_1', 'org_2'] });
    await h.login();
    expect(h.seen.find((s) => s.path === '/v1/api-keys')!.workspace).toBeNull();
  });

  it('says what to do when the account has no workspace, or login is off', async () => {
    const h = setup([ok], { workspaces: [] });
    await expect(h.login()).rejects.toMatchObject({ code: 'NO_WORKSPACE' });
    await expect(h.login({ clientId: '' })).rejects.toThrow('monid keys add');
  });

  it('labels each key uniquely and without the full host name', () => {
    expect(serverKeyLabel('box.corp.example', 0)).toBe('cli-box-1970-01-01T00:00:00');
  });
});
