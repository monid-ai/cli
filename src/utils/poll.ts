/** Polling ran out of time. Carries the last result seen, so the caller
 *  can still name the run (and its last status) it was waiting on. */
export class PollTimeoutError<T = unknown> extends Error {
  lastResult: T;

  constructor(timeoutMs: number, lastResult: T) {
    super(`Polling timed out after ${Math.round(timeoutMs / 1000)}s`);
    this.name = 'PollTimeoutError';
    this.lastResult = lastResult;
  }
}

/**
 * Poll a function until it returns a terminal result or timeout is reached.
 * Uses exponential backoff starting at 1s, maxing at 10s.
 */
export async function pollUntilDone<T>(
  fn: () => Promise<T>,
  isDone: (result: T) => boolean,
  timeoutMs: number = 300_000, // 5 minutes default
): Promise<T> {
  const startTime = Date.now();
  let delay = 1000; // start at 1s
  const maxDelay = 10_000; // cap at 10s

  while (true) {
    const result = await fn();
    if (isDone(result)) return result;

    const elapsed = Date.now() - startTime;
    if (elapsed >= timeoutMs) {
      throw new PollTimeoutError(timeoutMs, result);
    }

    // Never sleep past the deadline. The poll after this sleep then happens
    // at the deadline at the latest: a run that finished just in time is
    // still reported, and nothing is sent after the wait is over.
    await new Promise((resolve) => setTimeout(resolve, Math.min(delay, timeoutMs - elapsed)));
    delay = Math.min(delay * 1.5, maxDelay);
  }
}

/** One answer of a waited run request: the run, and the wait the server applied. */
export interface WaitedAnswer<T> {
  result: T;
  /**
   * Seconds from the answer's `Preference-Applied: wait=<n>`, or undefined
   * when the header is missing: an older server that ignores `Prefer` and
   * answered at once.
   */
  preferenceApplied?: number;
  /** How long the request took. */
  tookMs: number;
}

/**
 * Wait for a run with the server-side wait (RFC 7240 `Prefer: wait=N`) until
 * `deadline` (epoch ms).
 *
 * `fetch()` asks the server to hold the request up to the time left before
 * the deadline (`waitSecondsUntil`, re-read on every attempt, so a retry
 * never waits longer than what is left): the server clamps it to
 * the workspace's cap and says what it applied in `Preference-Applied`. A run
 * still going when the server answers is asked for again with the time that
 * is left, so a long `--wait` costs one request per server wait instead of a
 * poll every few seconds.
 *
 * After an answer that the server held for the whole wait it applied, the
 * next request goes at once: the wait itself was the pause. Any other answer
 * (no `Preference-Applied`, i.e. an older server that ignores `Prefer`; a
 * wait of 0; or an answer sooner than the applied wait) is followed by the
 * `pollUntilDone` backoff (1 s, x1.5, max 10 s), i.e. today's polling, so
 * requests are never sent in a tight loop.
 *
 * `first` is an answer already in hand (the `POST /v1/run`); without it the
 * first request is sent at once. Throws `PollTimeoutError` with the last run
 * when the deadline passes with the run still going.
 */
export async function waitUntilDone<T>(
  fetch: () => Promise<WaitedAnswer<T>>,
  isDone: (result: T) => boolean,
  deadline: number,
  first?: WaitedAnswer<T>,
): Promise<T> {
  const startedAt = Date.now();
  let delay = 1000;
  const maxDelay = 10_000;
  let answer = first ?? (await fetch());

  while (true) {
    if (isDone(answer.result)) return answer.result;

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new PollTimeoutError(Date.now() - startedAt, answer.result);
    }

    const pause = heldFullWait(answer) ? 0 : delay;
    if (pause > 0) {
      // Never sleep past the deadline: the request after this pause then asks
      // for `wait=0` at the latest, and nothing is sent after the wait is over.
      await new Promise((resolve) => setTimeout(resolve, Math.min(pause, remaining)));
    }
    delay = Math.min(delay * 1.5, maxDelay);
    answer = await fetch();
  }
}

/** Slack for timers and the network when telling a full wait from an early answer. */
const WAIT_SLACK_MS = 250;

/** Whether the server held this answer for the (non-zero) wait it applied. */
function heldFullWait(answer: WaitedAnswer<unknown>): boolean {
  const applied = answer.preferenceApplied;
  return applied !== undefined && applied > 0 && answer.tookMs >= applied * 1000 - WAIT_SLACK_MS;
}

/** Whole seconds left before `deadline` (epoch ms), never negative. */
export function waitSecondsUntil(deadline: number, now: number = Date.now()): number {
  return Math.max(0, Math.round((deadline - now) / 1000));
}
