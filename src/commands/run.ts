import chalk from 'chalk';
import { Command, ValidationError } from '@cliffy/command';
import { MonidAPI } from '../api/client.js';
import { ConfigManager } from '../config/manager.js';
import { handleError, misplacedInputHint, MonidError, withRunContext } from '../utils/error.js';
import { parseJsonArg, readJsonInputFile } from '../utils/input-file.js';
import { printUpdateNotice, applyUpdateNote } from '../utils/update-check.js';
import { formatRunDetail, resolveOutput, writeRunOutput, writeRunOutputJson, formatHints, saveRun, rateLimitText, pendingRunEnvelope, printPendingRun } from '../output/format.js';
import {
  startSpinner,
  succeedSpinner,
  failSpinner,
  updateSpinner,
  stopSpinner,
} from '../output/spinner.js';
import { statusBadge } from '../output/colors.js';
import { waitUntilDone, PollTimeoutError, type WaitedAnswer } from '../utils/poll.js';
import { getRunWaited } from './runs/get.js';
import { isTerminalRunStatus, runOutcome, type RunDetailResponse, type RunRateLimit } from '../api/types.js';
import { endpointOption, filePathOption } from '../utils/msys.js';

/**
 * When a shell strips the double quotes from inline JSON (Windows PowerShell
 * 5.1, or `monid.cmd` run from PowerShell 7.3+), `{"q": "a b"}` arrives as `{q: a b}` and is
 * split at the space, so cliffy only sees stray arguments. Say why.
 */
function strippedQuotesHint(error: Error): void {
  if (!(error instanceof ValidationError)) return;
  // `--no-wait` is the negation of `--wait`, so cliffy reports the pair as
  // one option given twice. Say what is wrong in the flags the user typed.
  if (/can only occur once/.test(error.message) && process.argv.includes('--no-wait')) {
    console.error('error: --no-wait and -w/--wait cannot be used together: pick one.');
    process.exit(error.exitCode);
  }
  if (!error.message.startsWith('No arguments allowed')) return;
  console.error(
    `error: ${error.message}\n` +
      'If you passed inline JSON with -i, --query or --path, your shell probably removed its double quotes ' +
      'and split it at spaces (Windows PowerShell 5.1 does this). Put the JSON in a file and pass it with ' +
      '-f, --query-file or --path-file, or escape each inner double quote as \\" (not enough for a value ending in a backslash).',
  );
  process.exit(error.exitCode);
}

/** A fresh `Idempotency-Key` for one `monid run` call. */
export function newIdempotencyKey(): string {
  return `cli-${crypto.randomUUID()}`;
}

export const runCommand = new Command()
  .name('run')
  .description('Execute a data endpoint and retrieve results.')
  .option('-p, --provider <provider:string>', 'Provider slug.', {
    required: true,
  })
  .option('-e, --endpoint <endpoint:string>', 'Endpoint name.', {
    required: true,
    value: endpointOption,
  })
  .option('-i, --input <input:string>', 'Body input JSON string.', { conflicts: ['input-file'] })
  .option('-f, --input-file <inputFile:string>', 'Read body input from a JSON file.', { value: filePathOption })
  .option('--query <query:string>', 'Query parameters JSON string.', { conflicts: ['query-file'] })
  .option('--query-file <queryFile:string>', 'Read query parameters from a JSON file.', { value: filePathOption })
  .option('--path <path:string>', 'Path parameters JSON string.', { conflicts: ['path-file'] })
  .option('--path-file <pathFile:string>', 'Read path parameters from a JSON file.', { value: filePathOption })
  .option('-w, --wait [timeout:number]', 'Wait for completion (timeout in seconds, default 300); the server holds the request until the run finishes.')
  .option('--no-wait', 'Return at once with the run ID, even on a sync endpoint (collect the result later with monid runs get).')
  .option('-o, --output <file:string>', 'Write the result body to a file; files in it (audio, images, documents) are saved next to it.', { value: filePathOption })
  .option('--save <file:string>', 'Write the whole run (status, provider response, cost, hints and output) to a file.', { value: filePathOption })
  .option(
    '--idempotency-key <key:string>',
    'Idempotency key for this run (default: a new one per call). Repeat a call with the same key and input to get the same run instead of a new, separately charged one.',
  )
  .option('-j, --json', 'Output as JSON.')
  .error(strippedQuotesHint)
  .action(async (options) => {
    const { provider, endpoint, json, wait, output, save } = options;
    const input = options.input as string | undefined;
    const inputFile = options.inputFile as string | undefined;
    const queryRaw = options.query as string | undefined;
    const pathRaw = options.path as string | undefined;
    const queryFile = options.queryFile as string | undefined;
    const pathFile = options.pathFile as string | undefined;
    // Every run carries a key, so the CLI can safely repeat a POST /v1/run
    // whose answer it never saw (socket drop, the edge's 504 on a slow sync
    // run): the repeat returns the same run, not a second charge. Printed on
    // such a failure so the caller can recover it the same way.
    const idempotencyKey =
      (options.idempotencyKey as string | undefined) ?? newIdempotencyKey();

    // Set as soon as the server has created a run, so a later failure
    // (a poll error, a --wait timeout) can still say which run to resume.
    let createdRun: { runId: string; status?: string } | undefined;
    // Set once --save holds the run: a later failure (in human mode, -o's
    // own write throws) must not replace it with the error.
    let savedRun = false;

    try {
      const config = new ConfigManager();
      const active = config.getActiveKey();
      if (!active) {
        throw new MonidError(
          'AUTH_FAILED',
          'No active API key. Run "monid keys add" to configure one.',
        );
      }

      // Parse body, query and path input: inline JSON or a JSON file.
      const bodyData = input ? parseJsonArg(input, '-i')
        : inputFile ? readJsonInputFile(inputFile) : undefined;
      const queryParams = queryRaw ? parseJsonArg(queryRaw, '--query')
        : queryFile ? readJsonInputFile(queryFile) : undefined;
      const pathParams = pathRaw ? parseJsonArg(pathRaw, '--path')
        : pathFile ? readJsonInputFile(pathFile) : undefined;

      const api = new MonidAPI({ apiKey: active.credential.key });

      if (!json) {
        startSpinner(`Starting run: ${provider}/${endpoint}...`);
      }

      // How long the server may hold the run (`Prefer`):
      //   -w [N]     `wait=<N>` (300 s without N): the server clamps it to the
      //              workspace's cap and answers when the run finishes or the
      //              wait is over; a run still going is then asked for again
      //              with the time left.
      //   --no-wait  `respond-async`: answer at once with the run ID.
      //   neither    no header: the server's default for the endpoint (wait
      //              on a sync endpoint, answer at once on an async one).
      // (-w 0 is falsy and, as before, means "don't wait": no header.)
      const waitStartedAt = Date.now();
      const deadline =
        wait ? waitStartedAt + (typeof wait === 'number' ? wait * 1000 : 300_000) : undefined;
      let runAnswer: { preferenceApplied?: number; tookMs: number } = { tookMs: 0 };
      const runWait =
        wait === false
          ? { respondAsync: true as const }
          : deadline !== undefined
            ? { until: deadline, onAnswer: (i: typeof runAnswer) => { runAnswer = i; } }
            : undefined;

      // Fire the run
      const runRes = await api.run(provider, endpoint, bodyData, queryParams, pathParams, {
        idempotencyKey,
        wait: runWait,
      });
      const runAnsweredAt = Date.now();
      // The run call's quota, `reset` counted from the moment it is printed:
      // a --json -o download can take a while after the run answered.
      const quotaNow = <D extends object>(doc: D): D =>
        runRes.rateLimit && 'rateLimit' in doc
          ? { ...doc, rateLimit: carryRateLimit(runRes.rateLimit, Date.now() - runAnsweredAt) }
          : doc;
      createdRun = { runId: runRes.runId, status: runRes.status };

      // Check if the run completed synchronously
      const isTerminal = isTerminalRunStatus(runRes.status);

      if (!wait && !isTerminal) {
        // Default: fire and return the run ID (only if not already complete)
        const updateInfo = await config.getUpdateInfo();
        if (json) {
          const doc = save ? saveRun(runRes, save, true) : runRes;
          const saved = quotaNow(output ? await writeRunOutputJson(doc, output, save ? [save] : []) : doc);
          const out = updateInfo ? applyUpdateNote(saved, updateInfo) : saved;
          console.log(JSON.stringify(out, null, 2));
        } else {
          succeedSpinner(`Run started: ${runRes.runId}`);
          console.log(`Run ID: ${runRes.runId}`);
          console.log(`Status: ${statusBadge(runRes.status)}`);
          if (runRes.cost !== undefined && runRes.cost !== null) {
            console.log(`Cost: $${runRes.cost.value.toFixed(4)} ${runRes.cost.currency}`);
          }
          if (runRes.providerResponse) {
            const httpStatus = runRes.providerResponse.httpStatus;
            const statusColor = httpStatus >= 400 ? chalk.red : httpStatus >= 200 && httpStatus < 300 ? chalk.green : chalk.yellow;
            console.log(`Response: ${statusColor(String(httpStatus))}`);
          }
          const quota = rateLimitText(runRes.rateLimit);
          if (quota) console.log(`Rate limit: ${quota}`);
          formatHints(runRes.hints ?? runRes.usage);
          if (updateInfo) printUpdateNotice(updateInfo);
        }
        if (save && !json) saveRun(runRes, save);
        savedRun = true;
        if (output && !json) {
          await writeRunOutput(runRes, output, false, save ? [save] : []);
          if (!resolveOutput(runRes)) {
            const runIdArg = `'${runRes.runId.replace(/'/g, "'\\''")}'`;
            const outputArg = `'${output.replace(/'/g, "'\\''")}'`;
            console.log(`Save the result later: monid runs get -r ${runIdArg} -w -o ${outputArg}`);
          }
        }
        return;
      }

      // Get the final result - either the sync response or poll for it
      let result: RunDetailResponse;
      // Set when --wait ran out of time with the run still going.
      let waitedSec: number | undefined;
      // Whether `result.rateLimit` is the run call's (re-dated on --json print).
      let quotaFromRunCall = isTerminal;

      if (isTerminal) {
        // Already complete - treat runRes as the full detail response
        result = runRes as RunDetailResponse;
      } else {
        // --wait mode: poll until done
        if (!json) {
          updateSpinner(`Running ${runRes.runId}...`);
        }

        // The POST already waited on the server: go on asking for the run
        // with the time left before the same deadline.
        const first: WaitedAnswer<RunDetailResponse> = {
          result: runRes as RunDetailResponse,
          ...runAnswer,
        };
        try {
          result = await waitUntilDone<RunDetailResponse>(
            async () => {
              const r = await getRunWaited(api, runRes.runId, deadline!);
              createdRun = { runId: runRes.runId, status: r.result.status };
              return r;
            },
            (r) => isTerminalRunStatus(r.status),
            deadline!,
            first,
          );
        } catch (err) {
          // A healthy run that outlived --wait is pending, not failed: hand
          // back its last state and how to resume, and exit 0.
          if (!(err instanceof PollTimeoutError)) throw err;
          result = err.lastResult as RunDetailResponse;
          // The time actually waited (the run call included), which a last
          // request can stretch.
          waitedSec = Math.round((Date.now() - waitStartedAt) / 1000);
        }
        // The poll's answer carries no quota; keep what the run call left,
        // with `reset` still counted from now rather than from the run call.
        // A pending run keeps it too: that is when a batch most needs to pace.
        if (runRes.rateLimit && result.rateLimit === undefined) {
          result = { ...result, rateLimit: carryRateLimit(runRes.rateLimit, Date.now() - runAnsweredAt) };
          quotaFromRunCall = true;
        }
      }

      const updateInfo = await config.getUpdateInfo();

      // The one verdict on the run: its status and the provider's answer
      // combined. A COMPLETED run whose provider failed is not a success to
      // show a green check for, and scripts need a non-zero exit code.
      const failed = runOutcome(result) === 'FAILED';

      if (waitedSec !== undefined) {
        // --save records the run as the API last sent it, still running.
        const doc = save ? saveRun(result, save, json) : result;
        savedRun = true;
        if (json) {
          const pending = pendingRunEnvelope(doc, waitedSec, output);
          const out = updateInfo ? applyUpdateNote(pending, updateInfo) : pending;
          console.log(JSON.stringify(out, null, 2));
        } else {
          succeedSpinner(`Run still ${result.status}: ${result.runId}`);
          printPendingRun(result, waitedSec, output);
          if (updateInfo) printUpdateNotice(updateInfo);
        }
        return;
      }

      if (json) {
        const doc = save ? saveRun(result, save, true) : result;
        const written = output ? await writeRunOutputJson(doc, output, save ? [save] : []) : doc;
        const saved = quotaFromRunCall ? quotaNow(written) : written;
        const out = updateInfo ? applyUpdateNote(saved, updateInfo) : saved;
        console.log(JSON.stringify(out, null, 2));
      } else {
        if (result.status === 'COMPLETED' && failed) {
          failSpinner(`Run completed with ${providerErrorText(result)}: ${result.runId}`);
        } else if (result.status === 'COMPLETED') {
          succeedSpinner(`Run completed: ${result.runId}`);
        } else if (result.status === 'BLOCKED') {
          failSpinner(`Run blocked: ${result.runId}`);
        } else if (result.status === 'STOPPED') {
          failSpinner(`Run stopped: ${result.runId}`);
        } else if (result.status === 'TIMED_OUT') {
          failSpinner(`Run timed out: ${result.runId}`);
        } else {
          failSpinner(`Run failed: ${result.runId}`);
        }
        formatRunDetail(result, { outputFile: output });
      }

      // Write the --save and -o files if requested (JSON mode wrote them above)
      if (save && !json) saveRun(result, save);
      savedRun = true;
      if (output && !json) await writeRunOutput(result, output, false, save ? [save] : []);

      if (!json && updateInfo) printUpdateNotice(updateInfo);

      // A finished run whose outcome is FAILED is shown above but is still a
      // failure to scripts: the provider failed (an error body, or a 4xx/5xx),
      // or the run failed, timed out, was stopped, or was blocked by a
      // workspace control (nothing ran). The same on the sync path AND after
      // --wait, so `monid run … -w && next` behaves the same whichever path
      // the endpoint takes. A run still going (PENDING) returned above with
      // exit 0. exitCode, not exit(), so a large --json body is not cut short.
      // Decided from the RUN (its outcome), never from the HTTP status of the
      // sync response: the only non-2xx run bodies the API sends are the
      // provider-mirrored COMPLETED and the 408 TIMED_OUT, both FAILED, and
      // the same runs must exit 1 when they arrive through the 200 poll.
      if (failed) process.exitCode = 1;
    } catch (err) {
      stopSpinner();
      if (createdRun) {
        err = withRunContext(err, { runId: createdRun.runId, status: createdRun.status });
      } else if (err instanceof MonidError) {
        err = withRunContext(err, { idempotencyKey });
      }
      // A 400 that names `queryParams.q` etc. does not say the value was sent
      // under the wrong flag; say which flag carries that slot.
      if (err instanceof MonidError && err.statusCode === 400) {
        const hint = misplacedInputHint(err.message, {
          body: Boolean(input || inputFile),
          query: Boolean(queryRaw || queryFile),
          path: Boolean(pathRaw || pathFile),
        });
        if (hint) err.message = `${err.message}\n  ${hint}`;
      }
      handleError(err, json, savedRun ? undefined : save);
    }
  });

/**
 * How a COMPLETED run's provider failed, for the summary line: "provider
 * error 503", or "provider error (HTTP 200)" when the provider sent an error
 * body under a status that does not itself say so.
 */
function providerErrorText(run: RunDetailResponse): string {
  const httpStatus = run.providerResponse?.httpStatus;
  if (httpStatus === undefined) return 'provider error';
  return httpStatus >= 400 ? `provider error ${httpStatus}` : `provider error (HTTP ${httpStatus})`;
}

/**
 * A run call's quota, `elapsedMs` later: `reset` is seconds from now, so the
 * time spent waiting comes off it (never below 0, the quota is back by then).
 */
export function carryRateLimit(rl: RunRateLimit, elapsedMs: number): RunRateLimit {
  if (rl.reset === undefined) return rl;
  return { ...rl, reset: Math.max(0, rl.reset - Math.floor(elapsedMs / 1000)) };
}
