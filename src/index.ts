import { Command, ValidationError } from '@cliffy/command';
import { applyNoColor } from './output/no-color.js';
import { configureNetwork } from './utils/network.js';
import { VERSION } from './config/constants.js';
import { balanceCommand } from './commands/balance.js';
import { spendCommand } from './commands/spend.js';
import { topupCommand } from './commands/topup.js';
import { keysCommand } from './commands/keys/index.js';
import { discoverCommand } from './commands/discover.js';
import { inspectCommand } from './commands/inspect.js';
import { tagsCommand } from './commands/tags.js';
import { runCommand } from './commands/run.js';
import { runsCommand } from './commands/runs/index.js';
import { resourcesCommand } from './commands/resources/index.js';
import { whoamiCommand } from './commands/whoami.js';
import { setupCommand } from './commands/setup.js';
import { skillCommand } from './commands/skill/index.js';
import { generateSessionIdCommand } from './commands/generate-session-id.js';
import { feedbackCommand } from './commands/feedback.js';
import { disputeCommand } from './commands/dispute.js';
import { walletCommand } from './commands/wallet/index.js';
import { sessionIdProblem, setSessionId } from './utils/agent-session.js';

const noColor = applyNoColor();
configureNetwork();

const cli = new Command()
  .name('monid')
  .version(VERSION)
  .description(
    'Monid CLI — discover, inspect, and run data endpoints across the web.',
  )
  // cliffy's help generator re-enables color on every call unless told not to.
  .help({ colors: !noColor })
  // Global so it works before or after any subcommand
  // (`monid discover -q "..." --session-id <id>`).
  .globalOption(
    '--session-id <id:string>',
    'Agent session ID to tag this call with (see `monid generate_session_id`). ' +
      'Or set MONID_SESSION_ID once for every command.',
    {
      value: (id: string) => {
        const problem = sessionIdProblem(id);
        if (problem) throw new ValidationError(`--session-id ${problem}.`);
        setSessionId(id);
        return id;
      },
    },
  )
  .action(function () {
    this.showHelp();
  })
  .command('discover', discoverCommand)
  .command('tags', tagsCommand)
  .command('inspect', inspectCommand)
  .command('run', runCommand)
  .command('runs', runsCommand)
  .command('resources', resourcesCommand)
  .command('whoami', whoamiCommand)
  .command('setup', setupCommand)
  .command('skill', skillCommand)
  .command('balance', balanceCommand)
  .command('spend', spendCommand)
  .command('topup', topupCommand)
  .command('wallet', walletCommand)
  .command('keys', keysCommand)
  .command('generate_session_id', generateSessionIdCommand)
  .command('feedback', feedbackCommand)
  .command('dispute', disputeCommand);

await cli.parse();
