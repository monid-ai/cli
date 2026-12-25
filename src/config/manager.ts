import { VERSION, UPDATE_CHECK_INTERVAL_MS, UPDATE_NOTICE_INTERVAL_MS } from './constants.js';
import { resolveConfigDir } from './paths.js';
import { YamlStore } from './store.js';
import { MonidError } from '../utils/error.js';
import { validateApiKeyFormat, extractApiKeyPrefix } from '../utils/keys.js';
import { fetchLatestVersion, isNewerVersion } from '../utils/update-check.js';
import type { UpdateInfo } from '../utils/update-check.js';
import type { ConfigSchema, CredentialsSchema, CredentialKey } from './types.js';

/** Environment variable that supplies the API key without the credential store. */
export const API_KEY_ENV_VAR = 'MONID_API_KEY';

export class ConfigManager {
  private config: YamlStore<ConfigSchema>;
  private credentials: YamlStore<CredentialsSchema>;
  private _updateCheckPromise: Promise<void> | null = null;
  private _latestVersion: string | undefined;
  /** The notice already decided for this process, so it is shown at most once per session. */
  private _updateInfo: Promise<UpdateInfo | null> | null = null;

  constructor() {
    const configDir = resolveConfigDir();

    this.config = new YamlStore<ConfigSchema>(configDir, 'config');
    this.credentials = new YamlStore<CredentialsSchema>(configDir, 'credentials', 0o600);

    // Defaults are applied on read and nothing is written just to read, so
    // `keys list`, `balance` or `discover` never need the config dir to be
    // writable (sandboxes that only allow the workspace refuse it).

    // Keep config version in sync with installed CLI version, but only
    // write when it differs. This is bookkeeping, so a failed write
    // (read-only config dir) must not fail the command.
    if (this.config.get('version') !== VERSION) {
      this.bestEffort(() => this.config.set('version', VERSION));
    }

    // Start background update check if cache is stale
    const lastCheck = this.config.get('last_update_check');
    const isStale =
      !lastCheck ||
      Date.now() - new Date(lastCheck).getTime() > UPDATE_CHECK_INTERVAL_MS;

    if (isStale) {
      this._updateCheckPromise = fetchLatestVersion()
        .then((version) => {
          if (version) this._latestVersion = version;
          const update: Partial<ConfigSchema> = {
            last_update_check: new Date().toISOString(),
          };
          if (version) update.latest_version = version;
          this.bestEffort(() => this.config.set(update));
        })
        .catch(() => {});
    }
  }

  /** Run a write that only caches state; ignore a config dir we cannot write. */
  private bestEffort(write: () => void): void {
    try {
      write();
    } catch {
      // EPERM / EACCES / EROFS: the state is re-derived on the next run.
    }
  }

  // --- Key management ---

  /**
   * The key commands authenticate with. `MONID_API_KEY`, when set and
   * non-empty, wins over the credential store, so an injected key works
   * with no config files; otherwise the stored active key.
   */
  getActiveKey(): { label: string; credential: CredentialKey } | undefined {
    const fromEnv = process.env[API_KEY_ENV_VAR]?.trim();
    if (fromEnv) {
      if (!validateApiKeyFormat(fromEnv)) {
        throw new MonidError(
          'AUTH_FAILED',
          `${API_KEY_ENV_VAR} is set but is not a valid API key. Expected: monid_<stage>_<secret>`,
        );
      }
      return {
        label: API_KEY_ENV_VAR,
        credential: {
          key: fromEnv,
          prefix: extractApiKeyPrefix(fromEnv),
          added_at: '',
        },
      };
    }
    const label = this.getActiveKeyLabel();
    if (!label) return undefined;
    const credential = this.getKey(label);
    if (!credential) return undefined;
    return { label, credential };
  }

  getActiveKeyLabel(): string {
    return this.config.get('active_key') ?? '';
  }

  activateKey(label: string): void {
    this.config.set('active_key', label);
  }

  getAllKeys(): Record<string, CredentialKey> {
    return this.credentials.get('keys') ?? {};
  }

  getKey(label: string): CredentialKey | undefined {
    const keys = this.getAllKeys();
    return keys[label];
  }

  addKey(label: string, key: string, prefix: string): void {
    const keys = this.getAllKeys();
    keys[label] = {
      key,
      prefix,
      added_at: new Date().toISOString(),
    };
    this.credentials.set('keys', keys);
  }

  removeKey(label: string): boolean {
    const keys = this.getAllKeys();
    if (!(label in keys)) return false;
    delete keys[label];
    this.credentials.set('keys', keys);

    if (this.getActiveKeyLabel() === label) {
      this.activateKey('');
    }
    return true;
  }

  hasKey(label: string): boolean {
    const keys = this.getAllKeys();
    return label in keys;
  }

  getKeyCount(): number {
    return Object.keys(this.getAllKeys()).length;
  }

  // --- Update check ---

  /**
   * The update to tell the user about, or null. A pending notice is returned
   * at most once per UPDATE_NOTICE_INTERVAL_MS for a given latest version
   * (and once per process), so it does not trail every command's output. A
   * newer release than the one last announced is shown right away.
   */
  getUpdateInfo(): Promise<UpdateInfo | null> {
    this._updateInfo ??= this.resolveUpdateInfo();
    return this._updateInfo;
  }

  private async resolveUpdateInfo(): Promise<UpdateInfo | null> {
    // If a background fetch is in progress, wait for it to finish
    if (this._updateCheckPromise) {
      await this._updateCheckPromise;
      this._updateCheckPromise = null;
    }

    const latestVersion =
      this._latestVersion ?? this.config.get('latest_version');
    if (!latestVersion) return null;
    if (!isNewerVersion(VERSION, latestVersion)) return null;

    const lastNotice = this.config.get('last_update_notice');
    const lastNoticeAt = lastNotice ? new Date(lastNotice).getTime() : NaN;
    const recentlyShown =
      this.config.get('last_update_notice_version') === latestVersion &&
      Number.isFinite(lastNoticeAt) &&
      Date.now() - lastNoticeAt < UPDATE_NOTICE_INTERVAL_MS &&
      lastNoticeAt <= Date.now();
    if (recentlyShown) return null;

    this.bestEffort(() =>
      this.config.set({
        last_update_notice: new Date().toISOString(),
        last_update_notice_version: latestVersion,
      }),
    );
    return { currentVersion: VERSION, latestVersion };
  }

  // --- Paths ---

  getConfigPath(): string {
    return this.config.path;
  }

  getCredentialsPath(): string {
    return this.credentials.path;
  }
}
