import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { amountToCents, formatMoney } from '../../utils/money.js';
import { resolveDate } from '../../utils/dates.js';
import { findPayeeIn, resolveCategoryId } from '../../utils/resolvers.js';
import { requireTransaction, updatePreservingChildAmount } from '../../utils/transactions.js';
import { describeError } from '../../utils/errors.js';
import { queueTransactionWrite } from '../../utils/transaction-writes.js';
import { syncNow } from '../../utils/sync-clock.js';
import { requireCategoryKept } from '../../utils/kept-category.js';
import { clearedRefusal } from '../../utils/kept-cleared.js';
import { findSavedRow } from '../../utils/write-marker.js';
import { MAX_ROWS, updateManyTransactions } from '../../utils/update-many.js';
import { accountPayees, ordinaryPayeeNote, transferAdvice } from '../../utils/account-payee.js';
import { linkRefusal, linkedTo, otherSideNote, resolveSchedule, scheduleLabel } from '../../utils/schedule-link.js';
import { applyRules } from '../../utils/apply-rules.js';

export interface UpdateTransactionInput {
  transaction_id: string;
  amount?: number;
  payee?: string;
  /** A name or id, or null to leave the transaction without a category. */
  category?: string | null;
  date?: string;
  notes?: string;
  cleared?: boolean;
  /** A name or id, or null to unlink the transaction. */
  schedule?: string | null;
}

/** Refuse a value of `cleared` that Actual would not keep, or should not (#342). */
async function requireClearedKept(id: string, cleared: boolean): Promise<void> {
  const row = await findSavedRow(id);
  if (!row) {
    throw new Error(`Transaction ${id} could not be read just now, so nothing was updated.`);
  }
  const why = clearedRefusal(row, cleared);
  if (why !== null) throw new Error(`Transaction ${id} ${why}. Nothing was updated.`);
}

/** The schedule to link to and what to say about it, or a refusal (#297). */
async function readLink(
  id: string,
  schedule: string | null,
): Promise<{ schedule: string | null; change: string; moves: boolean }> {
  const target = schedule === null ? null : await resolveSchedule(schedule);
  const row = await findSavedRow(id);
  if (!row) {
    throw new Error(`Transaction ${id} could not be read just now, so nothing was updated.`);
  }
  const why = linkRefusal(row, target?.id ?? null);
  if (why !== null) throw new Error(`Transaction ${id} ${why}. Nothing was updated.`);
  const moves = row.schedule !== (target?.id ?? null);
  const was = moves ? `it was linked to ${linkedTo(row) ?? 'none'}` : 'as it already was';
  return {
    moves,
    schedule: target?.id ?? null,
    change: `Schedule → ${target ? scheduleLabel(target) : 'none'} (${was})`,
  };
}

/**
 * The refusal for a payee that only names an account (#341).
 *
 * A payee with that name used to be created, which reads like a transfer in
 * the app and has nothing in the other account. The id of the account's own
 * payee does make the transfer, so that is what the reply gives.
 */
async function accountAsPayee(
  id: string,
  payees: Awaited<ReturnType<typeof api.getPayees>>,
  match: { name: string },
): Promise<Error> {
  const row = await findSavedRow(id);
  const accounts = await api.getAccounts();
  const { same, targets } = accountPayees(payees, accounts, match.name, [row?.account]);
  const intro = `"${match.name}" is one of your accounts, not a payee, so nothing was updated.`;
  if (targets.length === 0) {
    return new Error(
      same.some((p) => p.transfer_acct === row?.account)
        ? `${intro} This transaction is in that account, so it cannot be a transfer to it.`
        : `${intro} That account is closed, so this cannot become a transfer to it.`,
    );
  }
  if (row?.transferId && targets.some((p) => p.id === row.payee)) {
    return new Error(`${intro} This transaction is already a transfer to it.`);
  }
  const { ids, after } = transferAdvice(targets);
  return new Error(
    `${intro} To turn this transaction into a transfer to it, call again with payee: ${ids}. ${after}`,
  );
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

  const given = [
    input.amount,
    input.payee,
    input.category,
    input.date,
    input.notes,
    input.cleared,
    input.schedule,
  ];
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

  if (input.cleared !== undefined) {
    await requireClearedKept(input.transaction_id, input.cleared);
  }

  const link =
    input.schedule === undefined ? null : await readLink(input.transaction_id, input.schedule);

  // Before the payee as well: a payee that does not exist is created, and it
  // would stay there if the category or the date were then refused.
  const categoryId =
    typeof input.category === 'string' ? await resolveCategoryId(input.category) : null;
  const date = input.date === undefined ? undefined : resolveDate(input.date);

  const updates: Record<string, unknown> = {};
  const changes: string[] = [];
  let note: string | null = null;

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
    const wanted = input.payee.trim();
    const payee = findPayeeIn(payees, wanted);
    // Only its id can name the payee of an account here.
    if (payee?.transfer_acct && payee.id !== wanted) {
      throw await accountAsPayee(input.transaction_id, payees, payee);
    }
    // Before a payee that does not exist is created.
    if (typeof input.category === 'string') {
      await requireCategoryKept(input.transaction_id, 'set', payee?.transfer_acct ?? null);
    }
    // An existing payee, so nothing is created if these reads fail.
    if (payee && payee.id !== wanted) {
      const row = await findSavedRow(input.transaction_id);
      note = row && (await ordinaryPayeeNote(wanted, [row.account], false));
    }
    updates.payee = payee?.id ?? (await api.createPayee({ name: wanted }));
    changes.push(`Payee → ${payee?.name || wanted}`);
  }

  if (input.category === null) {
    updates.category = null;
    changes.push('Category → none, the transaction is now uncategorized');
  } else if (input.category !== undefined) {
    updates.category = categoryId;
    const categories = await api.getCategories();
    const cat = categories.find((c) => c.id === updates.category);
    changes.push(`Category → ${cat?.name || input.category}`);
  }

  if (date !== undefined) {
    updates.date = date;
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

  if (link !== null) {
    updates.schedule = link.schedule;
    changes.push(link.change);
  }

  // #25/#44: the guard that preserves a sub-transaction's amount lives in
  // updatePreservingChildAmount so every write path shares it.
  await updatePreservingChildAmount(input.transaction_id, updates);
  const otherSide = link?.moves ? await otherSideNote(input.transaction_id, link.schedule) : null;
  await syncNow();

  return [
    `Transaction ${input.transaction_id} updated:`,
    ...changes.map((c) => `  ${c}`),
    ...(otherSide ? ['', otherSide] : []),
    ...(note ? ['', note] : []),
  ];
}

/** What the tool takes: one id, a list that gets the same change, or rules to apply. */
interface ToolInput extends Omit<UpdateTransactionInput, 'transaction_id'> {
  transaction_id?: string;
  transaction_ids?: string[];
  confirm?: boolean;
  apply_rules?: string;
  account?: string;
  start_date?: string;
  end_date?: string;
  preview_code?: string;
}

async function runRules(input: ToolInput): Promise<{ lines: string[]; failed: boolean }> {
  const { apply_rules, transaction_ids, account, start_date, end_date, confirm, preview_code } =
    input;
  const own = [
    'transaction_id',
    'amount',
    'payee',
    'category',
    'date',
    'notes',
    'cleared',
    'schedule',
  ] as const;
  const extra = own.filter((name) => input[name] !== undefined);
  if (extra.length > 0) {
    throw new Error(
      `apply_rules takes its values from the rules, so it does not go with ${extra.join(', ')}. ` +
        'Choose the transactions with transaction_ids, or with account, start_date and end_date. ' +
        'Nothing was updated.',
    );
  }
  return await applyRules({
    rules: apply_rules!,
    transaction_ids,
    account,
    start_date,
    end_date,
    confirm,
    preview_code,
  });
}

async function updateOneOrMany(input: ToolInput): Promise<{ lines: string[]; failed: boolean }> {
  if (input.apply_rules !== undefined) return await runRules(input);
  const { apply_rules, account, start_date, end_date, preview_code, ...rest } = input;
  if ([account, start_date, end_date, preview_code].some((value) => value !== undefined)) {
    throw new Error(
      'account, start_date, end_date and preview_code only go with apply_rules. Nothing was updated.',
    );
  }
  const { transaction_id, transaction_ids, confirm, amount, date, ...fields } = rest;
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
      `To make the same change to up to ${MAX_ROWS}, pass transaction_ids instead: the first call shows what would change, and confirm: true applies it. ` +
      'To run saved rules on transactions already there, pass apply_rules.',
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
      schedule: z
        .string()
        .nullable()
        .optional()
        .describe('Name or ID of the schedule to link to, or null to unlink'),
      apply_rules: z
        .string()
        .optional()
        .describe(
          'A rule ID, or "all". Not with a new value for any field. Takes transaction_ids, or account and/or a date range',
        ),
      account: z.string().optional().describe('With apply_rules: account name or ID'),
      start_date: z.string().optional().describe('With apply_rules: first date'),
      end_date: z.string().optional().describe('With apply_rules: last date. Needs start_date'),
      confirm: z
        .boolean()
        .optional()
        .describe('With transaction_ids or apply_rules: apply what was previewed'),
      preview_code: z
        .string()
        .optional()
        .describe('With apply_rules and confirm: the code the preview gave'),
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
