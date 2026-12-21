import { tmpdir } from 'node:os';
import { posix } from 'node:path';
import { ValidationError } from '@cliffy/command';

/**
 * Git Bash / MSYS2 on Windows rewrite any argument that starts with `/` into
 * a Windows path before a native program (node.exe) sees it:
 * `-e /web/scrape` arrives as `C:/Program Files/Git/web/scrape`, and the API
 * answers "Endpoint not found". The usual workaround, MSYS_NO_PATHCONV=1,
 * switches that off for file paths too, so `-o /tmp/x.json` or
 * `-o /c/Users/me/x.json` then reach Node verbatim and resolve against the
 * current drive (`F:\tmp\x.json`, `C:\c\Users\…`): the run is billed but the
 * file cannot be written. These helpers undo both, so a command written for
 * bash works in Git Bash with or without MSYS_NO_PATHCONV.
 */

export interface MsysContext {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
}

const defaultContext = (): MsysContext => ({ env: process.env, platform: process.platform });

const DRIVE_PATH = /^[A-Za-z]:[\\/]/;

const slashes = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

/**
 * Windows directories MSYS may have mapped `/` to, most specific first:
 * the Git for Windows install dir (EXEPATH), the root above the shell MSYS
 * exported as SHELL (`…\usr\bin\bash.exe`), then the default install dirs.
 */
export function msysRoots(env: NodeJS.ProcessEnv): string[] {
  const roots: string[] = [];
  if (env.EXEPATH && DRIVE_PATH.test(env.EXEPATH)) roots.push(slashes(env.EXEPATH));
  const shell = env.SHELL ? slashes(env.SHELL) : '';
  const m = /^([A-Za-z]:\/.*?)\/usr\/bin\/[^/]+$/i.exec(shell);
  if (m) roots.push(m[1]);
  roots.push('C:/Program Files/Git', 'C:/Program Files (x86)/Git', 'C:/msys64', 'C:/msys32');
  return [...new Set(roots)];
}

/**
 * `-e` value as typed. Endpoints always start with `/`, never with a drive
 * letter, so a drive path on Windows is one MSYS rewrote: strip the MSYS root
 * it was put under. If the root is unknown, fail here with the fix rather
 * than send it and get "Endpoint not found".
 */
export function fromMsysEndpoint(endpoint: string, ctx: MsysContext = defaultContext()): string {
  if (ctx.platform !== 'win32' || !DRIVE_PATH.test(endpoint)) return endpoint;
  const path = endpoint.replace(/\\/g, '/');
  for (const root of msysRoots(ctx.env)) {
    if (path.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
      return path.slice(root.length);
    }
  }
  throw new ValidationError(
    `Endpoint "${endpoint}" looks like a path Git Bash rewrote; endpoints start with "/". ` +
      'Run the command with MSYS_NO_PATHCONV=1 (e.g. `MSYS_NO_PATHCONV=1 monid inspect -p … -e /web/scrape`).',
  );
}

/**
 * A file path (`-o`, `--save`, `-f`) as Windows sees it. Only inside an MSYS
 * shell (MSYSTEM set) on Windows, and only for POSIX-style absolute paths,
 * which MSYS left alone because MSYS_NO_PATHCONV was set:
 *   /c/Users/me/x  ->  C:/Users/me/x
 *   /tmp/x         ->  <%TEMP%>/x   (Git Bash and MSYS2 mount /tmp there)
 *   /other/x       ->  <MSYS root>/other/x
 * Anything else is returned unchanged.
 */
export function fromMsysPath(
  path: string,
  ctx: MsysContext = defaultContext(),
  // Git Bash mounts /tmp where Windows' GetTempPathW points: TMP before
  // TEMP. Node's tmpdir() checks TEMP first, so read them in that order.
  tmp: () => string = () => ctx.env.TMP || ctx.env.TEMP || tmpdir(),
): string {
  if (ctx.platform !== 'win32' || !ctx.env.MSYSTEM) return path;
  if (!path.startsWith('/') || path.startsWith('//')) return path;
  // MSYS resolves `.` and `..` before it picks a mount: `/./c/x` is `/c/x`.
  path = posix.normalize(path);

  const drive = /^\/([A-Za-z])(\/.*)?$/.exec(path);
  if (drive) return `${drive[1].toUpperCase()}:${drive[2] ?? '/'}`;

  const temp = /^\/tmp(\/.*)?$/.exec(path);
  if (temp) return `${slashes(tmp())}${temp[1] ?? ''}`;

  const [root] = msysRoots(ctx.env);
  return `${root}${path}`;
}

/** cliffy `value` handlers. */
export const endpointOption = (v: string) => fromMsysEndpoint(v);
export const filePathOption = (v: string) => fromMsysPath(v);
