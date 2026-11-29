import { Command } from '@cliffy/command';
import chalk from 'chalk';
import { MonidAPI } from '../api/client.js';
import { ConfigManager } from '../config/manager.js';
import { handleError, MonidError } from '../utils/error.js';
import { printUpdateNotice, applyUpdateNote } from '../utils/update-check.js';
import { fetchZeroBalanceNote } from '../utils/balance-hint.js';
import { formatDiscoverResults } from '../output/format.js';
import { startSpinner, succeedSpinner, stopSpinner } from '../output/spinner.js';

export const discoverCommand = new Command()
  .name('discover')
  .description('Search for data endpoints using natural language.')
  .option('-q, --query <query:string>', 'Search query.', { required: true })
  .option('-l, --limit <limit:number>', 'Maximum number of results (max 50).')
  .option('-s, --min-score <minScore:number>', 'Minimum relevance score (float, higher = more relevant filtering).')
  .option(
    '-u, --include-unavailable',
    'Include endpoints currently in outage (hidden by default, ranked last).',
  )
  .option('-j, --json', 'Output as JSON.')
  .action(async ({ query, limit, minScore, includeUnavailable, json }) => {
    try {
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
        startSpinner(`Searching for "${query}"...`);
      }

      const data = await api.discover(query, limit, minScore, includeUnavailable);
      const updateInfo = await config.getUpdateInfo();
      const balanceNote = await fetchZeroBalanceNote(api);

      if (json) {
        const withBalance: unknown = balanceNote
          ? { ...data, notes: [...(data.notes ?? []), balanceNote] }
          : data;
        const output = updateInfo ? applyUpdateNote(withBalance, updateInfo) : withBalance;
        console.log(JSON.stringify(output, null, 2));
      } else {
        succeedSpinner(`Found ${data.count} result(s)`);
        formatDiscoverResults(data);
        if (balanceNote) console.log(chalk.yellow(`\n  ${balanceNote}\n`));
        if (updateInfo) printUpdateNotice(updateInfo);
      }
    } catch (err) {
      stopSpinner();
      handleError(err, json);
    }
  });
