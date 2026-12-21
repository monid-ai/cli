/**
 * The `monid` executable (dist/index.js). It only checks the runtime, then
 * loads the bundled CLI (dist/cli.js), so it must parse on old Node: on Node
 * 18 the bundle itself is a SyntaxError ("Invalid regular expression flags")
 * with no hint of the cause.
 */
import * as http from 'node:http';
import { spawn } from 'node:child_process';
import { needsProxyRestart, nodeSupportError } from './utils/node-support.js';

const version = process.versions.node;
const unsupported = nodeSupportError(version);

if (unsupported) {
  console.error(unsupported);
  process.exit(1);
}

const canApplyProxyInProcess =
  typeof (http as unknown as { setGlobalProxyFromEnv?: unknown }).setGlobalProxyFromEnv === 'function';

if (needsProxyRestart(version, process.env, canApplyProxyInProcess)) {
  // Node prints an 'EnvHttpProxyAgent is experimental' warning on every run.
  const args = ['--disable-warning=UNDICI-EHPA', ...process.execArgv, ...process.argv.slice(1)];
  const child = spawn(process.execPath, args, {
    stdio: 'inherit',
    env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
  });
  const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, forward(signal));
  child.on('error', (err) => {
    console.error(`monid: could not restart with NODE_USE_ENV_PROXY=1 (${err.message}); set it yourself.`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    }
    else process.exit(code ?? 1);
  });
} else {
  // A computed specifier keeps the bundler from inlining the CLI here.
  const entry = new URL('./cli.js', import.meta.url).href;
  await import(entry);
}
