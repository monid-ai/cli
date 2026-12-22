export interface ConfigSchema {
  version: string;
  active_key: string;
  last_update_check?: string;
  latest_version?: string;
  /** When the update notice was last shown, and for which version. */
  last_update_notice?: string;
  last_update_notice_version?: string;
}

export interface CredentialKey {
  key: string;
  prefix: string;
  added_at: string;
}

export interface CredentialsSchema {
  keys: Record<string, CredentialKey>;
}
