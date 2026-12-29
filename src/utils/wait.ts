import { ValidationError } from '@cliffy/command';
import { MonidError } from './error.js';

/** How long a bare `-w` polls before returning a pending result. */
export const DEFAULT_WAIT_SEC = 300;

/** `-w, --wait` help text, with the default a bare `-w` uses. */
export const WAIT_DESCRIPTION =
  `Wait for completion. A bare -w polls for up to ${DEFAULT_WAIT_SEC}s; -w <seconds> sets your own limit.`;

const waitHint = (value: string) =>
  `-w/--wait takes an optional number of seconds, but got "${value}". ` +
  `Pass a bare -w to wait up to ${DEFAULT_WAIT_SEC}s, or a number such as -w 30.`;

/** A run ID is a 26-character ULID; anything else after `-w` is a typo. */
const RUN_ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/i;

/** A `-w` value read as cliffy's own number type does, or undefined if it is not a number. */
function asSeconds(value: string): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * The `-w, --wait [timeout:number]` value. Both commands register these
 * handlers under the type name `number` on purpose: cliffy only takes a value
 * starting with `-` (`-w -5`) for an optional option of that type name, so
 * zero and negative values keep parsing exactly as before.
 */
interface TypeInput {
  value: string;
}

/**
 * `monid run`: a number becomes seconds; anything else (`5s`, inline JSON a
 * shell split) fails with a hint instead of cliffy's bare type error.
 */
export function waitSecondsType({ value }: TypeInput): number {
  const n = asSeconds(value);
  if (n === undefined) throw new ValidationError(waitHint(value));
  return n;
}

/**
 * `monid runs get`: a non-numeric value is kept as a string, so the action
 * can give a swallowed run ID back (see splitWaitAndRunId).
 */
export function waitSecondsOrRunIdType({ value }: TypeInput): number | string {
  return asSeconds(value) ?? value;
}

/**
 * `monid runs get -w <runId>`: `-w` takes an optional value, so cliffy hands
 * the run ID to it. When no run ID came any other way and the value looks like
 * one, take it as the run ID and wait with the default limit. Any other
 * non-number (`-w 5s`) fails with the hint instead of being looked up.
 */
export function splitWaitAndRunId(
  wait: number | string | true | undefined,
  positional: string | undefined,
  option: string | undefined,
): { wait: number | true | undefined; positional: string | undefined } {
  if (typeof wait !== 'string') return { wait, positional };
  if (!positional && !option && RUN_ID_PATTERN.test(wait)) return { wait: true, positional: wait };
  throw new MonidError('INVALID_INPUT', waitHint(wait));
}
