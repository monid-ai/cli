import { Command } from '@cliffy/command';
import { skillGetCommand } from './get.js';

// `monid skill` on its own only shows help, so the help has to point at
// `monid skill get`: the description names it (also shown by `monid --help`)
// and the examples give the exact commands.
export const skillCommand = new Command()
  .name('skill')
  .description('Get the Monid skill that ships with this CLI: run "monid skill get".')
  .example('Print the skill', 'monid skill get')
  .example('Save the skill for your agent', 'monid skill get -o <skills dir>/monid/SKILL.md')
  .action(function () {
    this.showHelp();
  })
  .command('get', skillGetCommand);
