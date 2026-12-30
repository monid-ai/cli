import { Command } from '@cliffy/command';
import { MonidAPI } from '../../api/client.js';
import { ConfigManager } from '../../config/manager.js';
import { handleError, MonidError } from '../../utils/error.js';
import { printUpdateNotice, applyUpdateNote } from '../../utils/update-check.js';
import { formatRunDetail, writeRunOutput, writeRunOutputJson, saveRun, pendingRunEnvelope, printPendingRun } from '../../output/format.js';
import {
  startSpinner,
  succeedSpinner,
  failSpinner,
  updateSpinner,
  stopSpinner,
} from '../../output/spinner.js';
import { waitUntilDone, PollTimeoutError, type WaitedAnswer } from '../../utils/poll.js';
import { isTerminalRunStatus, type RunDetailResponse } from '../../api/types.js';
import { resolveRunId } from './run-id.js';
import { filePathOption } from '../../utils/msys.js';

export const runsGetCommand = new Command()
  .name('get')
  .description('Get the status and result of a run.')
  .arguments('[runId:string]')
  .option('-r, --run-id <runId:string>', 'Run ID to look up.')
  .option('-w, --wait [timeout:number]', 'Wait for completion (timeout in seconds, default 300); the server holds each request until the run finishes. Put the run ID before -w, or pass it with -r: -w takes an optional number and would swallow it.')
  .option('-o, --output <file:string>', 'Write the result body to a file; files in it (audio, images, documents) are saved next to it.', { value: filePathOption })
  .option('--save <file:string>', 'Write the whole run (status, provider response, cost, hints and output) to a file.', { value: filePathOption })
  .option('-j, --json', 'Output as JSON.')
  .action(async ({ runId: runIdOption, wait, json, output, save }, runIdArg) => {
    let runId: string | undefined;
    // Set once --save holds the run: a later failure (in human mode, -o's
    // own write throws) must not replace it with the error.
    let savedRun = false;
    try {
      const id = resolveRunId(runIdArg, runIdOption);
      runId = id;
      const config = new ConfigManager();
      const active = config.getActiveKey();
      if (!active) {
        throw new MonidError(
          'AUTH_FAILED',
          'No active API key. Run "monid keys add" to configure one.',
        );
      }

      const api = new MonidAPI({ apiKey: active.credential.key });

      if (!json) {
        startSpinner(`Fetching run ${runId}...`);
      }

      let result: RunDetailResponse;
      // Set when --wait ran out of time with the run still going.
      let waitedSec: number | undefined;

      if (wait !== undefined) {
        // Wait on the server (`Prefer: wait=<seconds left>`), asking again
        // with the time left while the run is still going.
        const timeoutMs =
          typeof wait === 'number' ? wait * 1000 : 300_000;

        if (!json) {
          updateSpinner(`Waiting for run ${runId}...`);
        }

        const waitStartedAt = Date.now();
        const deadline = waitStartedAt + timeoutMs;
        try {
          result = await waitUntilDone<RunDetailResponse>(
            () => getRunWaited(api, id, deadline),
            (r) => isTerminalRunStatus(r.status),
            deadline,
          );
        } catch (err) {
          if (!(err instanceof PollTimeoutError)) throw err;
          result = err.lastResult as RunDetailResponse;
          // The time actually waited, which a last request can stretch.
          waitedSec = Math.round((Date.now() - waitStartedAt) / 1000);
        }
      } else {
        result = await api.getRun(id);
      }

      const updateInfo = await config.getUpdateInfo();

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
        const saved = output ? await writeRunOutputJson(doc, output, save ? [save] : []) : doc;
        const out = updateInfo ? applyUpdateNote(saved, updateInfo) : saved;
        console.log(JSON.stringify(out, null, 2));
      } else {
        if (result.status === 'COMPLETED') {
          succeedSpinner(`Run completed: ${result.runId}`);
        } else if (result.status === 'FAILED') {
          failSpinner(`Run failed: ${result.runId}`);
        } else if (result.status === 'BLOCKED') {
          failSpinner(`Run blocked: ${result.runId}`);
        } else if (result.status === 'STOPPED') {
          succeedSpinner(`Run stopped: ${result.runId}`);
        } else if (result.status === 'TIMED_OUT') {
          failSpinner(`Run timed out: ${result.runId}`);
        } else {
          succeedSpinner(`Run status: ${result.status}`);
        }
        formatRunDetail(result, { outputFile: output });
      }

      // Write the --save and -o files if requested (JSON mode wrote them above)
      if (save && !json) saveRun(result, save);
      savedRun = true;
      if (output && !json) await writeRunOutput(result, output, false, save ? [save] : []);

      if (!json && updateInfo) printUpdateNotice(updateInfo);
    } catch (err) {
      stopSpinner();
      // A --wait timeout never reaches here: it is reported above as pending.
      handleError(err, json, savedRun ? undefined : save);
    }
  });

/**
 * One `GET /v1/runs/{runId}` that the server may hold until `deadline`, with
 * the `Preference-Applied` wait it answered with.
 */
export async function getRunWaited(
  api: MonidAPI,
  runId: string,
  deadline: number,
): Promise<WaitedAnswer<RunDetailResponse>> {
  let info: { preferenceApplied?: number; tookMs: number } = { tookMs: 0 };
  const result = await api.getRun(runId, {
    wait: { until: deadline, onAnswer: (i) => { info = i; } },
  });
  return { result, ...info };
}
