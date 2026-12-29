import type { PendingLogin } from '../api/device-login.js';

export interface ConfigSchema {
  version: string;
  active_key: string;
  last_update_check?: string;
  latest_version?: string;
}

export interface CredentialKey {
  key: string;
  prefix: string;
  added_at: string;
}

export interface CredentialsSchema {
  keys: Record<string, CredentialKey>;
  pending_login?: PendingLogin | null;
}
