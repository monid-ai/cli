import { Command } from '@cliffy/command';
import { skillGetCommand } from './get.js';

export const skillCommand = new Command()
  .name('skill')
  .description('Get the Monid skill that ships with this CLI.')
  .action(function () {
    this.showHelp();
  })
  .command('get', skillGetCommand);
