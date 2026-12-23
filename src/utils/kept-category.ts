import * as api from '@actual-app/api';
import { findSavedRow, type SavedRow } from './write-marker.js';
import { isOffBudget, type AccountLike } from './transfer-rule.js';

/** Why Actual keeps no category on a row. */
export type NoCategory = { split: true } | { split: false; here: string; there: string };

/**
 * Whether Actual keeps a category on a row, and why not (#305, #336).
 *
 * The update goes through without a complaint, so the reply said the category
 * was set, or removed, on a row that had none before and has none after:
 *
 *  - the parent of a split, whose categories live on its parts;
 *  - a transfer between two accounts on the same side of the budget, where
 *    Actual clears the category. A transfer that crosses the edge of the
 *    budget does carry one.
 *
 * `payeeAccount` is the account the payee will stand for once the same call
 * has changed it, or null when it will not stand for any. Left out, the payee
 * is not changing and the row's own is read.
 */
export function keepsNoCategory(
  row: SavedRow,
  change: 'set' | 'remove',
  accounts: readonly AccountLike[],
  payeeAccount?: string | null,
): NoCategory | null {
  if (row.isParent) return { split: true };
  // A row can name an account as its payee and have no matching row. Setting a
  // category makes Actual link it, which creates the matching row and clears
  // the category, so it is the payee that decides. Removing one is only
  // refused on a transfer that already exists.
  if (change === 'remove' && row.transferId === null) return null;
  const target = payeeAccount === undefined ? row.payeeTransferAccount : payeeAccount;
  if (!target) return null;
  const here = accounts.find((a) => a.id === row.account);
  const there = accounts.find((a) => a.id === target);
  if (here && there && isOffBudget(here) === isOffBudget(there)) {
    return { split: false, here: here.name, there: there.name };
  }
  return null;
}

/** Refuse a change of category on one row where Actual keeps none. */
export async function requireCategoryKept(
  id: string,
  change: 'set' | 'remove',
  payeeAccount?: string | null,
): Promise<void> {
  const row = await findSavedRow(id);
  if (!row) {
    throw new Error(`Transaction ${id} could not be read just now, so nothing was updated.`);
  }
  // Most rows name no account, and those need no second read.
  const target = payeeAccount === undefined ? row.payeeTransferAccount : payeeAccount;
  const accounts = target ? await api.getAccounts() : [];
  const none = keepsNoCategory(row, change, accounts, payeeAccount);
  if (none === null) return;
  if (none.split) {
    throw new Error(
      'This is a split transaction: its categories are on its parts, not on the transaction ' +
        `itself, so nothing was updated. To ${change === 'set' ? 'categorize a part' : 'leave a part without a category'}, ` +
        'pass the id of that part. get_transactions lists them.',
    );
  }
  throw new Error(
    `This is a transfer between ${none.here} and ${none.there}, which are on the same side ` +
      `of your budget. Actual keeps no category on those, so ${
        change === 'set' ? 'it cannot be given one' : 'there is none to remove'
      } and nothing was updated.`,
  );
}
