import { hostname } from 'node:os';
import { Command } from '@cliffy/command';
import { MonidAPI } from '../api/client.js';
import {
  defaultLoginDeps,
  discoverAuthServer,
  revokeToken,
  startDeviceLogin,
  waitForApproval,
  type LoginDeps,
  type PendingLogin,
} from '../api/device-login.js';
import { API_BASE_URL, OAUTH_CLIENT_ID, WEB_BASE_URL } from '../config/constants.js';
import { ConfigManager } from '../config/manager.js';
import { success } from '../output/colors.js';
import { handleError, MonidError } from '../utils/error.js';
import { extractApiKeyPrefix, obfuscateApiKey, validateApiKeyFormat } from '../utils/keys.js';

type KeyStore = Pick<
  ConfigManager,
  'hasKey' | 'addKey' | 'activateKey' | 'getPendingLogin' | 'setPendingLogin'
>;

export interface LoginOptions {
  label: string;
  /** false: print the link and exit; `resume` finishes later. */
  wait?: boolean;
  resume?: boolean;
  apiBaseUrl?: string;
  clientId?: string;
}

export type LoginResult =
  | { status: 'PENDING'; url: string; code: string; expiresAt: string }
  | { status: 'LOGGED_IN'; label: string; key: string; workspaceId: string };

/** Unique per login: the server rejects a label the workspace already uses. */
export function serverKeyLabel(host: string, now: number): string {
  return `cli-${host.split('.')[0] || 'device'}-${new Date(now).toISOString().slice(0, 19)}`;
}

export async function runLogin(
  opts: LoginOptions,
  store: KeyStore,
  onPrompt: (login: PendingLogin) => void,
  deps: LoginDeps = defaultLoginDeps,
): Promise<LoginResult> {
  // Before the person is asked to do anything: a login that cannot be saved
  // must not cost them an approval.
  if (store.hasKey(opts.label)) {
    throw new Error(`A key with label "${opts.label}" already exists. Pass a different -l <label>.`);
  }
  const apiBaseUrl = opts.apiBaseUrl ?? API_BASE_URL;

  let login: PendingLogin;
  if (opts.resume) {
    const saved = store.getPendingLogin();
    if (!saved) throw new MonidError('NO_PENDING_LOGIN', 'No login is waiting. Run `monid login` first.');
    login = saved;
  } else {
    const clientId = opts.clientId ?? OAUTH_CLIENT_ID;
    if (!clientId) {
      throw new MonidError(
        'LOGIN_UNAVAILABLE',
        `CLI login is not switched on yet. Create a key at ${WEB_BASE_URL}/access/api-keys and run \`monid keys add -l main\`.`,
      );
    }
    login = await startDeviceLogin(await discoverAuthServer(apiBaseUrl, deps), clientId, deps);
    onPrompt(login);
    if (opts.wait === false) {
      store.setPendingLogin(login);
      return {
        status: 'PENDING',
        url: login.verificationUrl,
        code: login.userCode,
        expiresAt: new Date(login.expiresAt).toISOString(),
      };
    }
  }

  let token: string;
  try {
    token = await waitForApproval(login, deps);
  } finally {
    // Approved, declined or expired: the code is spent either way.
    if (opts.resume) store.setPendingLogin(undefined);
  }

  try {
    // The workspace picked on the approval page travels in the token and wins
    // on the server. With exactly one workspace, name it in case it does not.
    const { workspaces } = await new MonidAPI({ baseUrl: apiBaseUrl, apiKey: token }).listWorkspaces();
    if (workspaces.length === 0) {
      throw new MonidError('NO_WORKSPACE', `Your account has no workspace yet. Open ${WEB_BASE_URL} to create one, then log in again.`);
    }
    const workspaceId = workspaces.length === 1 ? workspaces[0].workspaceId : undefined;
    const created = await new MonidAPI({ baseUrl: apiBaseUrl, apiKey: token, workspaceId }).createApiKey(
      serverKeyLabel(hostname(), deps.now()),
    );
    if (!validateApiKeyFormat(created.apiKey)) {
      throw new MonidError('INVALID_RESPONSE', 'The server returned a key in an unknown format.');
    }
    store.addKey(opts.label, created.apiKey, extractApiKeyPrefix(created.apiKey));
    store.activateKey(opts.label);
    return {
      status: 'LOGGED_IN',
      label: opts.label,
      key: obfuscateApiKey(created.apiKey),
      workspaceId: created.workspaceId,
    };
  } finally {
    await revokeToken(login, token, deps);
  }
}

export const loginCommand = new Command()
  .name('login')
  .description(
    'Log in or sign up from any browser, and save an API key here. Prints a link and a code for a person to approve.',
  )
  .option('-l, --label <label:string>', 'Local label for the new key.', { default: 'main' })
  .option('--no-wait', 'Print the link and exit. Finish with --resume after it is approved.')
  .option('--resume', 'Finish a login started with --no-wait.')
  .option('-j, --json', 'Output as JSON.')
  .action(async ({ label, wait, resume, json }) => {
    try {
      const result = await runLogin({ label, wait, resume }, new ConfigManager(), (login) => {
        // stderr, so --json keeps stdout parseable and the link shows at once.
        console.error(`Open this link in your own browser:\n\n  ${login.verificationUrl}\n`);
        console.error(`Check that it shows this code: ${login.userCode}\n`);
        if (wait !== false) console.error('Waiting for approval...');
      });
      if (json) {
        console.log(JSON.stringify(result, null, 2));
      } else if (result.status === 'PENDING') {
        console.log('After it is approved, run: monid login --resume');
      } else {
        success(`Logged in. Key "${result.label}" saved and active (${result.key}).`);
      }
    } catch (err) {
      handleError(err, json);
    }
  });
