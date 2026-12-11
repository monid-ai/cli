import { Command } from '@cliffy/command';
import { MonidAPI } from '../api/client.js';
import { ConfigManager } from '../config/manager.js';
import { handleError, MonidError } from '../utils/error.js';
import { printUpdateNotice, applyUpdateNote } from '../utils/update-check.js';
import { formatSpend } from '../output/format.js';
import { startSpinner, succeedSpinner, stopSpinner } from '../output/spinner.js';

export const spendCommand = new Command()
  .name('spend')
  .description('Summarize workspace spend by provider and endpoint.')
  .option('-r, --range <range:string>', 'Rolling 7d (default), 30d or 12m, or the calendar week, month or year so far.')
  .option('-t, --top <top:string>', 'How many providers and endpoints to list: 10 (default), 50 or all.')
  .option('-j, --json', 'Output as JSON.')
  .action(async ({ range, top, json }) => {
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
        startSpinner('Fetching spend...');
      }

      const data = await api.getUsage({ range, top });
      const updateInfo = await config.getUpdateInfo();

      if (json) {
        const output = updateInfo ? applyUpdateNote(data, updateInfo) : data;
        console.log(JSON.stringify(output, null, 2));
      } else {
        succeedSpinner('Spend retrieved');
        formatSpend(data);
        if (updateInfo) printUpdateNotice(updateInfo);
      }
    } catch (err) {
      stopSpinner();
      handleError(err, json);
    }
  });
