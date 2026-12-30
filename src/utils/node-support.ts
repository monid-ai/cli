/**
 * Startup checks the bin launcher (src/bin.ts) runs before loading the CLI.
 * Keep this file and its imports free of syntax newer than Node 14 (no RegExp
 * `v` flag etc.): it must still parse on the old Node it is warning about.
 */

/** The bundled CLI uses RegExp `v` (string-width) and other Node 20 APIs. */
export const MIN_NODE_MAJOR = 20;

const PROXY_VARS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];

function parse(version: string): [number, number] {
  const [major, minor] = version.replace(/^v/, '').split('.').map((n) => parseInt(n, 10));
  return [major || 0, minor || 0];
}

/** A clear message for a Node too old to even parse the CLI; '' when fine. */
export function nodeSupportError(version: string): string {
  const [major] = parse(version);
  if (major >= MIN_NODE_MAJOR) return '';
  return (
    `monid needs Node.js ${MIN_NODE_MAJOR} or newer, but this is Node.js ${version.replace(/^v/, '')}.\n` +
    'Install a current LTS (https://nodejs.org, or `nvm install --lts`), then run `npm install -g @monid-ai/cli`.'
  );
}

/** Node reads NODE_USE_ENV_PROXY=1 at startup from 22.21 and 24.0 on. */
export function supportsEnvProxyFlag(version: string): boolean {
  const [major, minor] = parse(version);
  return major >= 24 || (major === 22 && minor >= 21);
}

/**
 * Node's fetch ignores HTTPS_PROXY / HTTP_PROXY unless NODE_USE_ENV_PROXY=1
 * was set when the process started. The CLI turns it on in-process where Node
 * allows that (http.setGlobalProxyFromEnv, 24.14+ / 25.4+; see network.ts).
 * On 22.21+ and 24.0–24.13 it cannot, so the launcher restarts itself once
 * with NODE_USE_ENV_PROXY=1 instead of dialling the API directly and timing
 * out with ENOTFOUND / ETIMEDOUT behind the proxy.
 */
export function needsProxyRestart(
  version: string,
  env: Record<string, string | undefined>,
  canApplyInProcess: boolean,
): boolean {
  if (env.NODE_USE_ENV_PROXY) return false; // the user's choice, either way
  if (!PROXY_VARS.some((k) => !!env[k])) return false;
  if (canApplyInProcess) return false;
  return supportsEnvProxyFlag(version);
}
