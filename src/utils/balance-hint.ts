import type { BalanceResponse } from '../api/types.js';
import { WEB_BASE_URL } from '../config/constants.js';
import type { MonidAPI } from '../api/client.js';

/**
 * The one-line note `discover` adds when the wallet is empty: searching and
 * inspecting are free, but a run is blocked until the wallet is funded.
 * Returns undefined when there is balance to spend.
 */
export function zeroBalanceNote(
  data: Pick<BalanceResponse, 'balance' | 'topup'>,
): string | undefined {
  if (!(data.balance.value <= 0)) return undefined;
  const dashboard = data.topup?.dashboard ?? `${WEB_BASE_URL}/wallet`;
  const how = data.topup?.stripe
    ? `Top up at ${dashboard} or run: monid topup -a <AMOUNT>`
    : `Top up at ${dashboard}`;
  return `Wallet balance is $0.00: discover and inspect are free, but a run is blocked until you top up. ${how}`;
}

/**
 * Best-effort: the zero-balance note for the active key's workspace. Any
 * failure (a key without `wallet:read`, the network) returns undefined, so
 * the hint never breaks the command it rides on.
 */
export async function fetchZeroBalanceNote(
  api: Pick<MonidAPI, 'getBalance'>,
): Promise<string | undefined> {
  try {
    return zeroBalanceNote(await api.getBalance());
  } catch {
    return undefined;
  }
}
