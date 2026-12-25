import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigManager } from '../../src/config/manager.js';
import { VERSION } from '../../src/config/constants.js';

const savedConfigHome = process.env.XDG_CONFIG_HOME;
let home: string;
let configDir: string;

/** A cache stamp that is fresh, so the constructor does not call npm. */
const fresh = () => `last_update_check: "${new Date().toISOString()}"\n`;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'monid-config-'));
  process.env.XDG_CONFIG_HOME = home;
  configDir = join(home, 'monid');
  mkdirSync(configDir);
});

afterEach(() => {
  chmodSync(configDir, 0o755);
  rmSync(home, { recursive: true, force: true });
  if (savedConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedConfigHome;
});

describe('ConfigManager does not write on construction', () => {
  it('leaves an up-to-date config dir untouched', () => {
    const configFile = join(configDir, 'config.yaml');
    writeFileSync(configFile, `version: ${VERSION}\nactive_key: test\n${fresh()}`);
    const before = readFileSync(configFile, 'utf8');
    const mtime = statSync(configFile).mtimeMs;

    const config = new ConfigManager();
    config.getAllKeys();
    config.getActiveKey();

    expect(readFileSync(configFile, 'utf8')).toBe(before);
    expect(statSync(configFile).mtimeMs).toBe(mtime);
    // No credentials.yaml is created just by reading.
    expect(readdirSync(configDir)).toEqual(['config.yaml']);
  });

  it('applies defaults when the files do not exist', () => {
    writeFileSync(join(configDir, 'config.yaml'), `version: ${VERSION}\n${fresh()}`);
    const config = new ConfigManager();
    expect(config.getActiveKeyLabel()).toBe('');
    expect(config.getAllKeys()).toEqual({});
    expect(config.getKeyCount()).toBe(0);
  });

  it('still persists real changes', () => {
    writeFileSync(join(configDir, 'config.yaml'), `version: ${VERSION}\n${fresh()}`);
    const config = new ConfigManager();
    config.addKey('a', 'k', 'p');
    config.activateKey('a');
    const again = new ConfigManager();
    expect(again.getActiveKey()?.credential.key).toBe('k');
  });

  it('works from a read-only config dir, even when the stored version is stale', () => {
    if (process.getuid?.() === 0 || process.platform === 'win32') return; // chmod does not bind root
    writeFileSync(join(configDir, 'config.yaml'), `version: 0.0.1\nactive_key: test\n${fresh()}`);
    writeFileSync(join(configDir, 'credentials.yaml'),
      'keys:\n  test:\n    key: test-key\n    prefix: test\n    added_at: "2026-10-26T00:00:00.000Z"\n');
    chmodSync(configDir, 0o555);
    chmodSync(join(configDir, 'config.yaml'), 0o444);

    const config = new ConfigManager();
    expect(config.getActiveKey()?.credential.key).toBe('test-key');
    expect(() => config.activateKey('other')).toThrow(); // real writes still report
  });
});

describe('ConfigManager writes in sandboxes and on Windows', () => {
  const fsMod = fs as unknown as Record<string, unknown>;
  const saved: Record<string, unknown> = {};
  const patch = (name: string, impl: unknown) => {
    saved[name] = fsMod[name];
    fsMod[name] = impl;
  };
  const eperm = (syscall: string) => () => {
    throw Object.assign(new Error(`EPERM: operation not permitted, ${syscall}`), { code: 'EPERM', syscall });
  };
  afterEach(() => {
    for (const [name, impl] of Object.entries(saved)) fsMod[name] = impl;
  });

  it('saves a key when the dir refuses new (temp) files but the files are writable', () => {
    if (process.getuid?.() === 0 || process.platform === 'win32') return; // chmod does not bind root
    writeFileSync(join(configDir, 'config.yaml'), `version: ${VERSION}\nactive_key: old\n${fresh()}`);
    writeFileSync(join(configDir, 'credentials.yaml'), 'keys: {}\n', { mode: 0o600 });
    chmodSync(configDir, 0o555);
    const config = new ConfigManager();
    config.addKey('a', 'k', 'p');
    config.activateKey('a');
    expect(new ConfigManager().getActiveKey()?.credential.key).toBe('k');
  });

  it('saves a key when replacing the file by rename is refused (Windows EPERM)', () => {
    writeFileSync(join(configDir, 'config.yaml'), `version: ${VERSION}\nactive_key: old\n${fresh()}`);
    patch('renameSync', eperm('rename'));
    const config = new ConfigManager();
    config.addKey('a', 'k', 'p');
    config.activateKey('a');
    expect(new ConfigManager().getActiveKey()?.credential.key).toBe('k');
    // No temp files are left behind.
    expect(readdirSync(configDir).sort()).toEqual(['config.yaml', 'credentials.yaml']);
  });

  it('keeps credentials private to the user', () => {
    if (process.platform === 'win32') return;
    const config = new ConfigManager();
    config.addKey('a', 'k', 'p');
    expect(statSync(join(configDir, 'credentials.yaml')).mode & 0o077).toBe(0);
  });
});

describe('ConfigManager update notice', () => {
  /** A config with a fresh check that found `latest`, plus any extra lines. */
  const withLatest = (latest: string, extra = '') =>
    writeFileSync(join(configDir, 'config.yaml'), `version: ${VERSION}\n${fresh()}latest_version: "${latest}"\n${extra}`);

  it('shows the notice once, then not on the next commands of the day', async () => {
    withLatest('999.0.0');
    const first = new ConfigManager();
    expect(await first.getUpdateInfo()).toEqual({ currentVersion: VERSION, latestVersion: '999.0.0' });
    // Asked again in the same process: not repeated.
    expect(await first.getUpdateInfo()).toEqual({ currentVersion: VERSION, latestVersion: '999.0.0' });

    // The next command (a new process) does not print it again.
    expect(await new ConfigManager().getUpdateInfo()).toBeNull();
    expect(await new ConfigManager().getUpdateInfo()).toBeNull();
  });

  it('shows it again once a day has passed', async () => {
    const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    withLatest('999.0.0', `last_update_notice: "${yesterday}"\nlast_update_notice_version: "999.0.0"\n`);
    expect(await new ConfigManager().getUpdateInfo()).not.toBeNull();
  });

  it('shows a newer release right away even if an older one was announced today', async () => {
    withLatest('999.1.0', `last_update_notice: "${new Date().toISOString()}"\nlast_update_notice_version: "999.0.0"\n`);
    expect((await new ConfigManager().getUpdateInfo())?.latestVersion).toBe('999.1.0');
  });

  it('shows nothing when already on the latest version', async () => {
    withLatest(VERSION);
    expect(await new ConfigManager().getUpdateInfo()).toBeNull();
  });
});
