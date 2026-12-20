/**
 * The caller's agent session ID, sent as `X-Monid-Agent-Session-Id` on every
 * API request so the calls of one agent session can be correlated.
 *
 * Set per command with the global `--session-id <id>` option (works on every
 * subcommand, e.g. `monid discover -q "..." --session-id <id>`), or once per
 * shell with `MONID_SESSION_ID=<id>`. The flag wins over the variable. Get an
 * ID from `monid generate_session_id`.
 *
 * The value is self-reported metadata only: it never affects auth or billing.
 */

export const SESSION_ID_HEADER = 'X-Monid-Agent-Session-Id';
export const SESSION_ID_ENV = 'MONID_SESSION_ID';
/** The API ignores longer values. */
export const SESSION_ID_MAX_LENGTH = 256;

/** Printable ASCII only: anything else cannot be sent as a header value. */
const PRINTABLE = /^[\x20-\x7E]+$/;

let flagSessionId: string | undefined;

/**
 * Why `raw` is not a usable session ID, or undefined when it is. The value is
 * trimmed first.
 */
export function sessionIdProblem(raw: string): string | undefined {
  const v = raw.trim();
  if (!v) return 'must not be empty';
  if (v.length > SESSION_ID_MAX_LENGTH) {
    return `must be at most ${SESSION_ID_MAX_LENGTH} characters`;
  }
  if (!PRINTABLE.test(v)) return 'must contain printable ASCII characters only';
  return undefined;
}

/** Record the `--session-id` flag value (already validated). */
export function setSessionId(id: string | undefined): void {
  flagSessionId = id?.trim() || undefined;
}

/**
 * The session ID for this invocation: the `--session-id` flag, else a usable
 * `MONID_SESSION_ID`, else undefined. An unusable env value is ignored
 * rather than failing the command.
 */
export function getSessionId(): string | undefined {
  if (flagSessionId) return flagSessionId;
  const env = process.env[SESSION_ID_ENV];
  if (env === undefined || sessionIdProblem(env)) return undefined;
  return env.trim();
}
