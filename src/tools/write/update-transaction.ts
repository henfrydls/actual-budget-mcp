import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { amountToCents, formatMoney } from '../../utils/money.js';
import { resolveDate } from '../../utils/dates.js';
import { resolveCategoryId, resolvePayeeName } from '../../utils/resolvers.js';
import { requireTransaction, updatePreservingChildAmount } from '../../utils/transactions.js';
import { describeError } from '../../utils/errors.js';
import { queueTransactionWrite } from '../../utils/transaction-writes.js';
import { syncNow } from '../../utils/sync-clock.js';
import { requireCategoryKept } from '../../utils/kept-category.js';
import { MAX_ROWS, updateManyTransactions } from '../../utils/update-many.js';

export interface UpdateTransactionInput {
  transaction_id: string;
  amount?: number;
  payee?: string;
  /** A name or id, or null to leave the transaction without a category. */
  category?: string | null;
  date?: string;
  notes?: string;
  cleared?: boolean;
}

/**
 * Update fields of an existing transaction. Only the provided fields change.
 *
 * #25: updating a split sub-transaction without an explicit `amount` makes the
 * SDK reset that sub-transaction's amount to 0 (silent corruption of the split
 * total). To prevent this, when no `amount` is provided we look up the target;
 * if it is a sub-transaction (`is_child`), we re-send its current amount so it
 * is preserved. The preserved amount is not reported as a change.
 *
 * Returns the human-readable confirmation lines.
 */
export async function updateTransactionFields(input: UpdateTransactionInput): Promise<string[]> {
  await ensureConnection();

  const given = [input.amount, input.payee, input.category, input.date, input.notes, input.cleared];
  if (given.every((value) => value === undefined)) {
    throw new Error('No fields to update. Provide at least one field to change.');
  }

  // Before any field is resolved, because the payee branch below can create a
  // payee, and that would outlive the refusal (#296).
  await requireTransaction(input.transaction_id, 'updated');

  // Also before the payee branch, for the same reason. A new payee can turn a
  // transfer into an ordinary transaction, and then there is nothing to refuse.
  if (input.category === null && input.payee === undefined) {
    await requireCategoryKept(input.transaction_id, 'remove');
  }

  if (typeof input.category === 'string' && input.payee === undefined) {
    await requireCategoryKept(input.transaction_id, 'set');
  }

  const updates: Record<string, unknown> = {};
  const changes: string[] = [];

  if (input.amount !== undefined) {
    updates.amount = amountToCents(input.amount);
    changes.push(`Amount → ${formatMoney(updates.amount as number)}`);
  }

  if (input.payee !== undefined) {
    // #37: updateTransaction only accepts a payee *id*. `payee_name` is an
    // import-only convenience field, and passing it here makes the SDK throw
    // ("Field payee_name does not exist on table transactions") outside our
    // try/catch, which used to take the whole server process down.
    if (input.payee.trim() === '') {
      throw new Error(
        'Payee cannot be blank. Actual has no "no payee" value to set here; ' +
          'pass a payee name, or leave the payee out to keep the current one.',
      );
    }
    // An id may come straight from get_transactions output; treating it as a
    // name would create a junk payee named with the UUID.
    const payees = await api.getPayees();
    const byId = payees.find((p) => p.id === input.payee);
    const existing = byId?.id ?? (await resolvePayeeName(input.payee));
    // Only an id can name the payee of an account here, and it has to be known
    // before a payee that does not exist is created.
    if (typeof input.category === 'string') {
      await requireCategoryKept(input.transaction_id, 'set', byId?.transfer_acct ?? null);
    }
    updates.payee = existing ?? (await api.createPayee({ name: input.payee }));
    changes.push(`Payee → ${byId?.name || input.payee}`);
  }

  if (input.category === null) {
    updates.category = null;
    changes.push('Category → none, the transaction is now uncategorized');
  } else if (input.category !== undefined) {
    updates.category = await resolveCategoryId(input.category);
    const categories = await api.getCategories();
    const cat = categories.find((c) => c.id === updates.category);
    changes.push(`Category → ${cat?.name || input.category}`);
  }

  if (input.date !== undefined) {
    updates.date = resolveDate(input.date);
    changes.push(`Date → ${updates.date}`);
  }

  if (input.notes !== undefined) {
    updates.notes = input.notes;
    changes.push(`Notes → ${input.notes}`);
  }

  if (input.cleared !== undefined) {
    updates.cleared = input.cleared;
    changes.push(`Cleared → ${input.cleared}`);
  }

  // #25/#44: the guard that preserves a sub-transaction's amount lives in
  // updatePreservingChildAmount so every write path shares it.
  await updatePreservingChildAmount(input.transaction_id, updates);
  await syncNow();

  return [`Transaction ${input.transaction_id} updated:`, ...changes.map((c) => `  ${c}`)];
}

/** What the tool takes: one id, or a list that gets the same change. */
interface ToolInput extends Omit<UpdateTransactionInput, 'transaction_id'> {
  transaction_id?: string;
  transaction_ids?: string[];
  confirm?: boolean;
}

async function updateOneOrMany(input: ToolInput): Promise<{ lines: string[]; failed: boolean }> {
  const { transaction_id, transaction_ids, confirm, amount, date, ...fields } = input;
  const listed = transaction_ids !== undefined && transaction_ids.length > 0;
  if ((transaction_id !== undefined) === listed) {
    throw new Error(
      'Pass either transaction_id or transaction_ids' +
        `${listed ? ', not both' : ''}. Nothing was updated.`,
    );
  }
  if (transaction_id !== undefined) {
    const lines = await updateTransactionFields({ transaction_id, amount, date, ...fields });
    return { lines, failed: false };
  }
  if (amount !== undefined || date !== undefined) {
    throw new Error(
      'amount and date are only changed one transaction at a time, with transaction_id. ' +
        'Nothing was updated.',
    );
  }
  return await updateManyTransactions({ transaction_ids: transaction_ids!, confirm, ...fields });
}

export function registerUpdateTransaction(server: Registrar): void {
  server.tool(
    'update_transaction',
    'Update fields of an existing transaction. Only the fields you provide will be changed. ' +
      `To make the same change to up to ${MAX_ROWS}, pass transaction_ids instead: the first call shows what would change, and confirm: true applies it.`,
    {
      transaction_id: z.string().optional().describe('Transaction ID'),
      transaction_ids: z
        .array(z.string())
        .optional()
        .describe('Several transaction IDs, in place of transaction_id. Not with amount or date.'),
      amount: z
        .number()
        .optional()
        .describe('New amount (negative for expenses, positive for income). Human amounts, not cents.'),
      payee: z.string().optional().describe('New payee name'),
      category: z
        .string()
        .nullable()
        .optional()
        .describe('New category name or ID, or null to leave the transaction uncategorized'),
      date: z
        .string()
        .optional()
        .describe('New date (YYYY-MM-DD or "today", "yesterday")'),
      notes: z.string().optional().describe('New notes'),
      cleared: z.boolean().optional().describe('Whether the transaction is cleared'),
      confirm: z.boolean().optional().describe('With transaction_ids: apply what was previewed'),
    },
    { title: 'Edit transaction', readOnlyHint: false, idempotentHint: true },
    async (input) =>
      // Serialised with every other transaction write, so two calls
      // sent without awaiting the first cannot read each other half
      // done (#111).
      queueTransactionWrite(async () => {
      try {
        const { lines, failed } = await updateOneOrMany(input);
        return {
          content: [{ type: 'text', text: lines.join('\n') }],
          ...(failed ? { isError: true } : {}),
        };
      } catch (error) {
        const message = describeError(error);
        return {
          content: [{ type: 'text', text: `Error: ${message}` }],
          isError: true,
        };
      }
      },
    ),
  );
}
