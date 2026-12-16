import * as api from '@actual-app/api';
import { transactionsQuery } from './transaction-query.js';

/**
 * The row an id names, or a refusal saying that no row has it (#296).
 *
 * `updateTransaction` on an id that matches nothing changes nothing and does
 * not throw, so without this a mistyped id was answered "updated". The tools
 * that write by id ask here first, before any other side effect: an update
 * that also names a new payee would otherwise create the payee and then fail.
 *
 * It reads `all`, which returns split parents and their parts as separate
 * rows, so a part's id comes back as the part, with `is_child` set, and a
 * parent's id as the parent. `inline`, which this used to read, has no parent
 * rows at all, and `grouped` answers a part's id with its parent (#25). The
 * view does not hide closed accounts or dates after today either, which is
 * what `delete_transaction` measured for #103.
 *
 * What it does not close: just after a delete, the first query can still
 * return the deleted row, so an update sent in that window is answered as if
 * the row were there. That window is documented in `delete-transaction.ts`.
 */
export async function requireTransaction(
  id: string,
  verb: string,
): Promise<{ id: string; amount: number; is_child?: boolean }> {
  const result = await api.runQuery(
    transactionsQuery('all').filter({ id }).select(['id', 'amount', 'is_child']),
  );
  const row = (
    result as { data?: Array<{ id: string; amount: number; is_child?: boolean }> } | undefined
  )?.data?.[0];
  if (!row) {
    throw new Error(
      `No transaction with id ${id} exists in this budget, so nothing was ${verb}. ` +
        'Check the id with get_transactions.',
    );
  }
  return row;
}

/**
 * Update a transaction without destroying a split child's amount.
 *
 * #25/#44: `updateTransaction` resets a sub-transaction's amount to 0 when the
 * update omits `amount`, which silently unbalances the parent split: the tool
 * reports success while the children stop summing to the parent. The guard has
 * to live on every path that updates a transaction, so it lives here rather
 * than being repeated (and forgotten) per tool.
 *
 * When no `amount` is supplied, the target is read through `requireTransaction`,
 * which refuses an id that matches nothing (#296); if it is a split child, its
 * current amount is re-sent so the value is preserved. A caller that supplies
 * the amount has the row already, which is why the read is skipped then: a
 * tool taking an id from the user asks `requireTransaction` itself.
 */
export async function updatePreservingChildAmount(
  id: string,
  updates: Record<string, unknown>,
): Promise<void> {
  const safe = { ...updates };

  if (safe.amount === undefined) {
    const txn = await requireTransaction(id, 'updated');
    if (txn.is_child) {
      safe.amount = txn.amount;
    }
  }

  await api.updateTransaction(id, safe as Parameters<typeof api.updateTransaction>[1]);
}
