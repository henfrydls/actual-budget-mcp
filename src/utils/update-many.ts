import * as api from '@actual-app/api';
import { ensureConnection } from '../connection.js';
import { ordinaryPayeeNote } from './account-payee.js';
import { describeError } from './errors.js';
import { formatTable } from './formatters.js';
import { keepsNoCategory } from './kept-category.js';
import { clearedRefusal } from './kept-cleared.js';
import { formatMoney } from './money.js';
import { findPayeeIn, resolveCategoryId } from './resolvers.js';
import { linkRefusal, linkedTo, resolveSchedule, scheduleLabel } from './schedule-link.js';
import { syncNow } from './sync-clock.js';
import { updatePreservingChildAmount } from './transactions.js';
import { findSavedRowsByMarker, type SavedRow } from './write-marker.js';

/** The most transactions one call changes. A preview longer than this is not read. */
export const MAX_ROWS = 100;

/** The same change for every transaction in the list. */
export interface UpdateManyInput {
  transaction_ids: string[];
  payee?: string;
  category?: string | null;
  notes?: string;
  cleared?: boolean;
  schedule?: string | null;
  confirm?: boolean;
}

export interface UpdateManyOutcome {
  lines: string[];
  /** True when something that was asked for is not in the budget. */
  failed: boolean;
}

/** One field of the change: what a row has, and what it will have. */
interface Change {
  label: string;
  /** What goes to Actual. Absent while the payee it names does not exist yet. */
  key: 'payee' | 'category' | 'notes' | 'cleared' | 'schedule';
  value: unknown;
  to: string;
  current: (row: SavedRow) => string;
  has: (row: SavedRow) => boolean;
}

const NOTHING = 'Nothing was updated.';

export const count = (n: number) => `${n} transaction${n === 1 ? '' : 's'}`;

/**
 * Work out the change once, for all the rows.
 *
 * Nothing is created here. A payee that does not exist is reported with no
 * value, and is created after the caller has confirmed.
 */
async function readChanges(input: UpdateManyInput): Promise<Change[]> {
  const changes: Change[] = [];

  if (input.payee !== undefined) {
    const wanted = input.payee.trim();
    if (wanted === '') throw new Error(`Payee cannot be blank. ${NOTHING}`);
    const payee = findPayeeIn(await api.getPayees(), wanted);
    // Every row would become a transfer and get a matching row in the other
    // account. That is worth a look at each one.
    if (payee?.transfer_acct) {
      throw new Error(
        `"${payee.name}" is one of your accounts, so this would turn each transaction into a ` +
          `transfer to it. Do that one at a time, with transaction_id. ${NOTHING}`,
      );
    }
    changes.push({
      label: 'Payee',
      key: 'payee',
      value: payee?.id,
      to: payee?.name ?? wanted,
      current: (row) => row.payeeName ?? 'none',
      has: (row) => payee !== undefined && row.payee === payee.id,
    });
  }

  if (input.category !== undefined) {
    const id = input.category === null ? null : await resolveCategoryId(input.category);
    const name =
      id === null ? 'none' : ((await api.getCategories()).find((c) => c.id === id)?.name ?? id);
    changes.push({
      label: 'Category',
      key: 'category',
      value: id,
      to: name,
      current: (row) => row.categoryName ?? 'none',
      has: (row) => row.category === id,
    });
  }

  if (input.notes !== undefined) {
    const notes = input.notes;
    changes.push({
      label: 'Notes',
      key: 'notes',
      value: notes,
      to: notes === '' ? 'none' : notes,
      current: (row) => row.notes ?? 'none',
      has: (row) => (row.notes ?? '') === notes,
    });
  }

  if (input.cleared !== undefined) {
    const cleared = input.cleared;
    changes.push({
      label: 'Cleared',
      key: 'cleared',
      value: cleared,
      to: cleared ? 'yes' : 'no',
      current: (row) => (row.cleared ? 'yes' : 'no'),
      has: (row) => row.cleared === cleared,
    });
  }

  if (input.schedule !== undefined) {
    const target = input.schedule === null ? null : await resolveSchedule(input.schedule);
    changes.push({
      label: 'Schedule',
      key: 'schedule',
      value: target?.id ?? null,
      to: target ? scheduleLabel(target) : 'none',
      current: (row) => linkedTo(row) ?? 'none',
      has: (row) => row.schedule === (target?.id ?? null),
    });
  }

  if (changes.length === 0) {
    throw new Error('No fields to update. Provide at least one field to change.');
  }
  return changes;
}

/** Why a row cannot take the change, or null when it can. */
function refusal(
  row: SavedRow,
  input: UpdateManyInput,
  schedule: string | null | undefined,
  accounts: Awaited<ReturnType<typeof api.getAccounts>>,
): string | null {
  const newPayee = input.payee !== undefined;
  // Measured: taking the payee off one side of a transfer deletes the row on
  // the other side. With both sides in the list, the second is gone by the
  // time its turn comes.
  if (newPayee && row.transferId !== null) {
    return 'is a transfer, and a new payee would delete its matching row. Change it on its own';
  }
  // Any write to such a row makes Actual create the matching one.
  if (!newPayee && !row.isParent && row.payeeTransferAccount !== null && row.transferId === null) {
    return (
      `has your account ${row.payeeName ?? ''} as its payee and no matching row, and any change ` +
      'would make Actual create one'
    );
  }
  if (input.cleared !== undefined) {
    const why = clearedRefusal(row, input.cleared);
    if (why !== null) return why;
  }
  if (schedule !== undefined) {
    const why = linkRefusal(row, schedule);
    if (why !== null) return why;
  }
  if (input.category !== undefined) {
    const none = keepsNoCategory(
      row,
      input.category === null ? 'remove' : 'set',
      accounts,
      newPayee ? null : undefined,
    );
    if (none?.split) return 'is a split, whose categories are on its parts. Pass the ids of the parts';
    if (none && !none.split) {
      return (
        `is a transfer between ${none.here} and ${none.there}, on the same side of your ` +
        'budget, where Actual keeps no category'
      );
    }
  }
  return null;
}

function preview(rows: SavedRow[], pending: SavedRow[], changes: Change[]): string {
  const cells = (row: SavedRow) =>
    changes.map((c) => (c.has(row) ? `${c.to} (already)` : `${c.current(row)} → ${c.to}`));
  const table = formatTable(
    ['transaction_id', 'Date', 'Payee', 'Amount', ...changes.map((c) => `${c.label} (change)`)],
    rows.map((row) => [
      row.id,
      row.date,
      row.payeeName ?? '',
      formatMoney(row.amount),
      ...cells(row),
    ]),
    ['left', 'left', 'left', 'right', ...changes.map(() => 'left' as const)],
  );
  const already = rows.length - pending.length;
  const reconciled = pending.filter((row) => row.reconciled).length;
  const creates = changes.find((c) => c.key === 'payee' && c.value === undefined);
  const link = changes.find((c) => c.key === 'schedule');
  const listed = new Set(rows.map((row) => row.id));
  const otherSides = link
    ? pending.filter((row) => !link.has(row) && row.transferId && !listed.has(row.transferId))
    : [];
  return [
    `Nothing was updated yet. This would change ${count(pending.length)}` +
      (already > 0 ? `; ${already} already ${already === 1 ? 'has' : 'have'} these values:` : ':'),
    '',
    table,
    '',
    ...(creates ? [`There is no payee called "${creates.to}", so it would be created.`, ''] : []),
    ...(reconciled > 0
      ? [`${reconciled} of the ones that would change ${reconciled === 1 ? 'is' : 'are'} reconciled.`, '']
      : []),
    ...(otherSides.length > 0
      ? [
          `${otherSides.length} of them ${otherSides.length === 1 ? 'is a transfer, and its other side gets' : 'are transfers, and their other sides get'} ` +
            'the same schedule.',
          '',
        ]
      : []),
    'To apply it, call again with the same arguments and confirm: true. To leave a ' +
      'transaction out, take its id off the list.',
  ].join('\n');
}

/**
 * Make the same change to a list of transactions (#298).
 *
 * The first call only shows what would change. The one with `confirm` reads
 * and checks everything again, because the budget can have moved in between.
 *
 * The check is all or nothing: one transaction that cannot take the change
 * and none is written. The write is not, since Actual offers nothing to undo
 * half of it, so afterwards the rows are read back and the reply says which
 * ones have the change and which do not.
 */
export async function updateManyTransactions(input: UpdateManyInput): Promise<UpdateManyOutcome> {
  await ensureConnection();

  const ids = [...new Set(input.transaction_ids.map((id) => id.trim()))];
  if (ids.length > MAX_ROWS) {
    throw new Error(
      `${ids.length} transactions is more than the ${MAX_ROWS} one call takes. ${NOTHING}`,
    );
  }

  const changes = await readChanges(input);
  const saved = await findSavedRowsByMarker(ids);
  if (saved === null) {
    throw new Error('The transactions could not be read just now, so nothing was updated.');
  }
  const accounts = await api.getAccounts();
  const schedule = changes.find((c) => c.key === 'schedule')?.value as string | null | undefined;
  const problems = ids.flatMap((id) => {
    const row = saved.get(id);
    const why = row ? refusal(row, input, schedule, accounts) : 'does not exist in this budget';
    return why === null ? [] : [`  ${id} ${why}.`];
  });
  if (problems.length > 0) {
    throw new Error(
      `${count(problems.length)} of ${ids.length} cannot take this change, so none was ` +
        `updated:\n${problems.join('\n')}`,
    );
  }

  const rows = ids.map((id) => saved.get(id)!);
  const pending = rows.filter((row) => !changes.every((c) => c.has(row)));
  // Also when there is nothing to change: these may be rows that were meant to
  // be transfers and got the ordinary payee before.
  const note = await ordinaryPayeeNote(
    input.payee,
    rows.map((row) => row.account),
    true,
  );
  const noted = note === null ? [] : ['', note];
  if (pending.length === 0) {
    return {
      lines: [`Nothing to update: all ${ids.length} already have these values.`, ...noted],
      failed: false,
    };
  }
  if (!input.confirm) {
    return { lines: [preview(rows, pending, changes), ...noted], failed: false };
  }

  const outcome = await write(pending, changes, rows.length - pending.length);
  return { ...outcome, lines: [...outcome.lines, ...noted] };
}

async function write(
  pending: SavedRow[],
  changes: Change[],
  already: number,
): Promise<UpdateManyOutcome> {
  const updates = Object.fromEntries(changes.map((c) => [c.key, c.value]));
  return await writeRows(
    pending.map((row) => ({ id: row.id, updates })),
    {
      before: async () => {
        if (!('payee' in updates) || updates.payee !== undefined) return;
        const name = changes.find((c) => c.key === 'payee')!.to;
        updates.payee = await api.createPayee({ name });
      },
      summary: changes.map((c) => `  ${c.label} → ${c.to}`),
      already,
      again: 'The same call can be repeated: those that already have the change are left alone.',
    },
  );
}

/** The fields a list of transactions can be given. */
export type RowUpdates = Record<string, unknown>;

function hasUpdates(row: SavedRow | undefined, updates: RowUpdates): boolean {
  if (!row) return false;
  return Object.entries(updates).every(([key, value]) =>
    key === 'notes' ? (row.notes ?? '') === (value ?? '') : row[key as keyof SavedRow] === value,
  );
}

/**
 * Write each row's change, read the rows back, and say which ones have it.
 *
 * Actual offers nothing to undo half of a list, so what the reply says comes
 * from the budget and not from how far the loop got.
 */
export async function writeRows(
  rows: Array<{ id: string; updates: RowUpdates }>,
  options: { before?: () => Promise<void>; summary: string[]; already: number; again: string },
): Promise<UpdateManyOutcome> {
  const { summary, already } = options;
  let failure: unknown;
  try {
    await options.before?.();
    for (const row of rows) await updatePreservingChildAmount(row.id, row.updates);
    await syncNow();
  } catch (error) {
    failure = error;
  }

  const reason = failure === undefined ? '' : describeError(failure, { omitUncertainWriteCaution: true });
  const after = await findSavedRowsByMarker(rows.map((row) => row.id));
  if (after === null) {
    return {
      failed: failure !== undefined,
      lines:
        failure === undefined
          ? [`Updated ${count(rows.length)}:`, ...summary]
          : [
              `The update failed, and the transactions could not be read back to see which of ` +
                `the ${rows.length} have the change. Look at them with get_transactions ` +
                `before trying again. The error was: ${reason}`,
            ],
    };
  }

  const done = rows.filter((row) => hasUpdates(after.get(row.id), row.updates));
  const missed = rows.filter((row) => !done.includes(row));
  if (missed.length === 0) {
    return {
      failed: false,
      lines: [
        `Updated ${count(done.length)}:`,
        ...summary,
        ...(already > 0 ? [`${already} already had these values.`] : []),
        ...(failure === undefined
          ? []
          : [`All of them were saved, and then Actual reported an error. Do not repeat it: ${reason}`]),
      ],
    };
  }
  return {
    failed: true,
    lines: [
      `Only ${done.length} of ${rows.length} were updated.` +
        (reason === '' ? '' : ` The error was: ${reason}`),
      ...summary,
      'Updated:',
      ...(done.length > 0 ? done.map((row) => `  ${row.id}`) : ['  none']),
      'Not updated:',
      ...missed.map((row) => `  ${row.id}`),
      options.again,
    ],
  };
}
