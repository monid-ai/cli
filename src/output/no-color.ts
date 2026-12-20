import chalk from 'chalk';
import { setColorEnabled } from '@jsr/std__fmt/colors';

/**
 * https://no-color.org: color is off when NO_COLOR is set to a non-empty
 * value. NODE_DISABLE_COLORS is honored too, as Node itself does.
 */
export function colorDisabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return Boolean(env.NO_COLOR) || Boolean(env.NODE_DISABLE_COLORS);
}

/**
 * Turn off every ANSI source the CLI uses when the environment asks for it:
 * chalk (our own output; chalk 5 does not read NO_COLOR) and the std/fmt
 * colors behind cliffy's help and --version (they only honor Deno.noColor,
 * which is undefined on Node). Returns whether color was disabled.
 */
export function applyNoColor(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!colorDisabled(env)) return false;
  chalk.level = 0;
  setColorEnabled(false);
  return true;
}
