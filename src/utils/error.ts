import chalk from 'chalk';
import { WEB_BASE_URL } from '../config/constants.js';
import { PollTimeoutError } from './poll.js';
import { formatHints, saveRun } from '../output/format.js';
import { isTerminalRunStatus, type RunStatus } from '../api/types.js';

/** A 429's rate-limit headers, as numbers (`RateLimit-Limit` → `limit`, ...). */
export interface RateLimitDetails {
  limit?: number;
  remaining?: number;
  reset?: number;
}

/** What a failed call knows beyond its HTTP status. */
export interface RunErrorContext {
  /** The server-side run the failure belongs to, when one exists. */
  runId?: string;
  /** Last known run status, when the failure happened while waiting. */
  status?: string;
  /** Whole seconds from a 429's `Retry-After` header. */
  retryAfterSec?: number;
  /**
   * What the command asked for (`tinyfish /search`, `discover`, ...). The
   * API's 429 never names the rule that fired; the CLI knows the call.
   */
  limitedOn?: string;
  /**
   * A 429's `RateLimit-Limit` / `-Remaining` / `-Reset` headers, as numbers.
   * Only the values the server sent as numbers are present.
   */
  rateLimit?: RateLimitDetails;
  /** The error body's `hints`: what to do next, rendered for the CLI. */
  hints?: Record<string, unknown>;
  /**
   * The `Idempotency-Key` a `monid run` sent. When the failure left it
   * unknown whether the run was created (no response, a gateway 504),
   * repeating the command with this key returns that run instead of
   * starting — and charging — a second one.
   */
  idempotencyKey?: string;
  /**
   * False when the request never left this machine (the connection could not
   * be established), so the server did nothing: for `monid run`, no run was
   * created. Unset when that is not known.
   */
  requestSent?: boolean;
}

export class MonidError extends Error {
  code: string;
  statusCode?: number;
  runId?: string;
  status?: string;
  retryAfterSec?: number;
  limitedOn?: string;
  rateLimit?: RateLimitDetails;
  hints?: Record<string, unknown>;
  idempotencyKey?: string;
  requestSent?: boolean;

  constructor(
    code: string,
    message: string,
    statusCode?: number,
    context?: RunErrorContext,
  ) {
    super(message);
    this.name = 'MonidError';
    this.code = code;
    this.statusCode = statusCode;
    this.runId = context?.runId;
    this.status = context?.status;
    this.retryAfterSec = context?.retryAfterSec;
    this.limitedOn = context?.limitedOn;
    this.rateLimit = context?.rateLimit;
    this.hints = context?.hints;
    this.idempotencyKey = context?.idempotencyKey;
    this.requestSent = context?.requestSent;
  }
}

/**
 * The 402 message: the server's own text (it names the shortfall). How to
 * top up is the API's `top up the wallet` hint, printed under it — ONE
 * action, chosen by the key's scope — so the message adds none of its own.
 * Only a body with no message (a gateway page) gets the dashboard link.
 */
export function insufficientFundsMessage(err: MonidError): string {
  if (err.message && err.message !== 'HTTP 402') return err.message;
  // No message, but the hint names the action: don't add a second one.
  return err.hints?.['top up the wallet']
    ? 'Not enough wallet balance.'
    : `Not enough wallet balance. Top up at ${WEB_BASE_URL}/wallet.`;
}

/**
 * A promo code the workspace (or user) already redeemed: the server's text,
 * plus what to do next. `wallet promo-codes list` can omit a signup credit
 * granted at signup, so "already redeemed" is the authoritative answer and
 * the credit is not to be retried.
 */
export function alreadyRedeemedMessage(err: MonidError): string {
  if (
    err.code !== 'PROMO_CODE_REDEEMED_BY_WORKSPACE' &&
    err.code !== 'PROMO_CODE_REDEEMED_BY_USER'
  ) {
    return err.message;
  }
  return (
    `${err.message}\n  The credit is already granted, so there is nothing more to redeem.` +
    ` "monid wallet promo-codes list" may not show it.`
  );
}

/** `Rate limited on tinyfish /search. Retry after 37s.` */
export function rateLimitedMessage(err: MonidError): string {
  const on = err.limitedOn ? ` on ${err.limitedOn}` : '';
  const wait =
    err.retryAfterSec !== undefined ? ` Retry after ${err.retryAfterSec}s.` : ' Please try again later.';
  return `Rate limited${on}.${wait}`;
}

/**
 * Return `err` as a MonidError that carries the run it belongs to, so a
 * failure AFTER the server created the run (a poll error, a --wait timeout)
 * never loses the run id the user needs to resume with `monid runs get`.
 */
export function withRunContext(err: unknown, context: RunErrorContext): MonidError {
  if (err instanceof MonidError) {
    err.runId ??= context.runId;
    err.status ??= context.status;
    err.idempotencyKey ??= context.idempotencyKey;
    return err;
  }
  const message = err instanceof Error ? err.message : String(err);
  const code = err instanceof PollTimeoutError ? 'POLL_TIMEOUT' : 'UNKNOWN';
  return new MonidError(code, message, undefined, context);
}

/**
 * Build a user-friendly message for common HTTP error codes.
 * Always returns a helpful message regardless of --json mode.
 */
export function friendlyMessage(err: MonidError): string {
  const serverMsg = err.message;

  switch (err.statusCode) {
    case 400:
      return `Invalid input: ${serverMsg}`;
    case 401:
      return `API key is expired or invalid. Get a new one at ${WEB_BASE_URL}/access/api-keys`;
    case 402:
      return insufficientFundsMessage(err);
    case 403:
      // Keys made before a scope existed lack it (`usage:read` for `monid
      // spend`), and the API sends no next step, so name one.
      return err.code === 'INSUFFICIENT_SCOPE'
        ? `Access denied: ${serverMsg}. Create a key that has it at ${WEB_BASE_URL}/access/api-keys, then add and use it with "monid keys add -l <label> -k <key>" and "monid keys activate -l <label>".`
        : `Access denied: ${serverMsg}`;
    case 404:
      return `Not found: ${serverMsg}`;
    case 409:
      return alreadyRedeemedMessage(err);
    case 429:
      return rateLimitedMessage(err);
    default:
      if (err.statusCode && err.statusCode >= 500) {
        return serverMsg
          ? `Something went wrong. Please try again later. (${serverMsg})`
          : `Something went wrong. Please try again later.`;
      }
      return serverMsg;
  }
}

/** A `monid run` failure that leaves it unknown whether the run was created. */
function runMayExist(err: unknown, code: string): boolean {
  const status = err instanceof MonidError ? err.statusCode : undefined;
  if (err instanceof MonidError && err.requestSent === false) return false;
  return (
    code === 'NETWORK_ERROR' ||
    code === 'IDEMPOTENCY_KEY_IN_USE' ||
    // A 2xx the CLI could not read: the run was probably created.
    code === 'INVALID_RESPONSE' ||
    (status !== undefined && status >= 500)
  );
}

/**
 * Print a user-friendly error message and mark the process as failed.
 * If --json mode, output structured JSON error with friendly message.
 *
 * This sets process.exitCode rather than calling process.exit(): exiting
 * while handles (spinner, stdin, fetch sockets) are still closing trips the
 * libuv `UV_HANDLE_CLOSING` assertion on Windows. Callers must return after
 * calling it; the process exits on its own once the event loop drains.
 *
 * `savePath` (--save) gets the same `{ error }` document --json prints, so
 * the file says this call failed instead of keeping an earlier call's run.
 */
export function handleError(err: unknown, json: boolean = false, savePath?: string): void {
  let code = 'UNKNOWN';
  let message: string;
  let context: RunErrorContext = {};

  if (err instanceof MonidError) {
    code = err.code;
    message = friendlyMessage(err);
    context = err;
  } else if (err instanceof Error) {
    message = err.message;
  } else {
    message = String(err);
  }

  const out: Record<string, unknown> = { code, message };
  if (context.runId) out.runId = context.runId;
  if (context.status) out.status = context.status;
  // Pacing details are for scripts: they must not have to parse the message
  // to learn how long to wait or which limit fired. `retryAfterSeconds` is
  // flat because it is the one value a script acts on (a 429, or a 503 while
  // a workspace is provisioning); the rest of a 429 sits in `rateLimit`.
  if (context.retryAfterSec !== undefined) out.retryAfterSeconds = context.retryAfterSec;
  if (code === 'RATE_LIMITED') {
    const rateLimit = {
      ...(context.limitedOn ? { on: context.limitedOn } : {}),
      ...context.rateLimit,
    };
    if (Object.keys(rateLimit).length > 0) out.rateLimit = rateLimit;
  }
  if (context.hints) out.hints = context.hints;
  // Only where it is the way back to a run whose fate is unknown.
  if (context.idempotencyKey && !context.runId && runMayExist(err, code)) {
    out.idempotencyKey = context.idempotencyKey;
  }
  // A `monid run` whose request never left: say outright that no run exists,
  // so a script re-runs it instead of guessing (MON-1547).
  if (context.idempotencyKey && !context.runId && context.requestSent === false) {
    out.runCreated = false;
  }

  if (json) {
    const doc = savePath ? saveRun({ error: out }, savePath, true) : { error: out };
    console.log(JSON.stringify(doc, null, 2));
    process.exitCode = 1;
    return;
  }

  console.error(`${chalk.red('monid: error:')} ${message}`);
  if (context.runId) {
    console.error(
      `  Run ID: ${context.runId}${context.status ? ` (status: ${context.status})` : ''}`,
    );
    // "keeps going" is only true while the run is not terminal: an error
    // after a COMPLETED run (e.g. -o to an unwritable path) must not claim
    // the run is still in progress.
    const inProgress = !context.status || !isTerminalRunStatus(context.status as RunStatus);
    console.error(
      chalk.gray(
        inProgress
          ? `  The run keeps going. Check it with: monid runs get -r ${context.runId}`
          : `  Inspect it with: monid runs get -r ${context.runId}`,
      ),
    );
  } else if (out.idempotencyKey) {
    // No run id came back, but the run may exist (the edge gave up on a slow
    // sync run, the socket dropped). The key gets it back without a new charge.
    console.error(`  Idempotency key: ${context.idempotencyKey}`);
    if (code !== 'NETWORK_ERROR') {
      const wait = context.retryAfterSec !== undefined ? `Wait ${context.retryAfterSec}s, then repeat` : 'Repeat';
      console.error(
        chalk.gray(
          `  The run may still have been created. ${wait} the same command with --idempotency-key '${context.idempotencyKey}' to get it without a second charge.`,
        ),
      );
    }
  }

  // AUTH_FAILED: the CLI's own "no key configured"; UNAUTHENTICATED: the
  // API rejected the key.
  if (code === 'AUTH_FAILED' || code === 'UNAUTHENTICATED') {
    console.error(
      chalk.gray("  Run 'monid keys add' to configure an API key."),
    );
  }

  // The API's next-step hints, under the message — on stderr, so a piped
  // stdout stays clean.
  formatHints(context.hints, console.error);

  if (savePath) saveRun({ error: out }, savePath);
  process.exitCode = 1;
}

/** Which of `monid run`'s inputs the user passed, inline or from a file. */
export interface RunInputFlags {
  body: boolean;
  query: boolean;
  path: boolean;
}

/**
 * The API reports a field in the wrong place as a validation error that names
 * only the slot it looked in (`queryParams.q: expected string, received
 * undefined`). It cannot know the user put the value under -i. The CLI can:
 * when the error names `queryParams.<f>`, `pathParams.<f>` or `body.<f>` and
 * that input was not passed, say which flag carries that slot.
 * Returns '' when there is nothing useful to add.
 */
export function misplacedInputHint(message: string, passed: RunInputFlags): string {
  const slots = [
    { key: 'queryParams', flag: '--query', fileFlag: '--query-file', label: 'query parameter', used: passed.query },
    { key: 'pathParams', flag: '--path', fileFlag: '--path-file', label: 'path parameter', used: passed.path },
    { key: 'body', flag: '-i', fileFlag: '-f', label: 'body field', used: passed.body },
  ];
  for (const slot of slots) {
    if (slot.used) continue;
    // Only a root slot: `body.queryParams.q` is a body field, not a query one.
    const m = new RegExp(`(?:^|[^\\w.])${slot.key}\\.([\\w-]+(?:\\.[\\w-]+)*)`).exec(message);
    if (!m) continue;
    const field = m[1]!;
    // `address.city` is a nested field: show {"address": {"city": ...}}.
    const example = field.split('.').reduceRight((inner, key) => `{"${key}": ${inner}}`, '...');
    const where = passed.body && slot.key !== 'body'
      ? ' (-i is the request body, not query or path parameters)'
      : '';
    return (
      `Hint: "${field}" is a ${slot.label} for this endpoint. ` +
      `Pass it with ${slot.flag} '${example}' (or ${slot.fileFlag})${where}. ` +
      'Run "monid inspect" to see which flag each field belongs to.'
    );
  }
  return '';
}
