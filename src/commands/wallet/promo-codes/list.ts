import { Command } from '@cliffy/command';
import { MonidAPI } from '../../../api/client.js';
import { ConfigManager } from '../../../config/manager.js';
import { handleError, MonidError } from '../../../utils/error.js';
import { printUpdateNotice, applyUpdateNote } from '../../../utils/update-check.js';
import { formatPromoCodesList, withSignupCreditNote } from '../../../output/format.js';
import { startSpinner, succeedSpinner, stopSpinner } from '../../../output/spinner.js';

export const walletPromoCodesListCommand = new Command()
  .name('list')
  .description(
    'List the promo codes this workspace has redeemed. The signup credit shows as "Signup credit (MONID-SIGNUP)"; one granted at signup can be missing. Redeeming MONID-SIGNUP tells: "already redeemed" means it has it, otherwise the credit is redeemed then.',
  )
  .option('-l, --limit <limit:number>', 'Maximum number of codes to list.')
  .option('--cursor <cursor:string>', 'Pagination cursor.')
  .option('-j, --json', 'Output as JSON.')
  .action(async ({ limit, cursor, json }) => {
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
        startSpinner('Fetching promo codes...');
      }

      const data = withSignupCreditNote(await api.listPromoCodes(limit, cursor));
      const updateInfo = await config.getUpdateInfo();

      if (json) {
        const output = updateInfo ? applyUpdateNote(data, updateInfo) : data;
        console.log(JSON.stringify(output, null, 2));
      } else {
        succeedSpinner(`Found ${data.items.length} redeemed promo code(s)`);
        formatPromoCodesList(data);
        if (updateInfo) printUpdateNotice(updateInfo);
      }
    } catch (err) {
      stopSpinner();
      handleError(err, json);
    }
  });
