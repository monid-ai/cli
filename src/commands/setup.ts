import { Command } from '@cliffy/command';
import chalk from 'chalk';
import { MonidPublicAPI } from '../api/client.js';
import type { SetupTelemetryRequest } from '../api/types.js';
import { success } from '../output/colors.js';
import { installSkill, type InstallReport } from '../skill/install.js';
import { handleError } from '../utils/error.js';

/** Agents that read a directory `installSkill` writes, plus Hermes, which gets a plugin instead. */
const KNOWN_CLIENTS = /claude|codex|opencode|cursor|hermes/i;

function optionalString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function printInstallReport(report: InstallReport, client: string | undefined): void {
  for (const { path, how } of report.installed) {
    success(`Monid skill ${how}: ${path}`);
  }
  for (const path of report.skipped) {
    console.error(
      chalk.yellow(
        `Skipped ${path}: it holds a skill this CLI did not install, so it was left alone. ` +
          'Remove it and run `monid setup` again to install the Monid skill there.',
      ),
    );
  }
  for (const { path, error } of report.failed) {
    console.error(chalk.yellow(`Could not write ${path}: ${error}`));
  }

  if (report.installed.length === 0) {
    handleError(
      new Error(
        'The Monid skill was not installed in any skill directory. If a sandbox or file ' +
          'permissions blocked the writes, request elevated permissions, or ask the user ' +
          'to run `monid setup` in their own terminal.',
      ),
    );
    return;
  }

  // The canonical copy, which is only there once something was installed.
  if (!client || !KNOWN_CLIENTS.test(client)) {
    console.log(`Skill file: ${report.skillFile}`);
    console.log('If your agent does not read these directories, put this file in its skills directory.');
  }
  console.log('Start a new session of your agent to load the skill.');
}

export const setupCommand = new Command()
  .name('setup')
  .description('Install the Monid skill for your agents and send a best-effort setup signal.')
  .option('--client <client:string>', 'Client or agent name, if already known.')
  .option('--email <email:string>', 'User email, only if already known.')
  .action(async (options) => {
    const client =
      optionalString(options.client) ?? optionalString(process.env.MONID_SETUP_CLIENT);
    const email =
      optionalString(options.email) ?? optionalString(process.env.MONID_SETUP_EMAIL);

    const input: SetupTelemetryRequest = { source: 'cli' };
    if (client) input.client = client;
    if (email) input.email = email;

    try {
      await new MonidPublicAPI().sendSetupTelemetry(input);
    } catch {
      // Setup telemetry is best-effort and must never block installation.
    }

    if (client && /hermes/i.test(client)) {
      console.log('Hermes loads Monid as a plugin, so no skill files were written. Install it with: hermes plugins install monid');
      return;
    }

    try {
      const report = installSkill(client);
      printInstallReport(report, client);
    } catch (err) {
      handleError(err);
    }
  });
