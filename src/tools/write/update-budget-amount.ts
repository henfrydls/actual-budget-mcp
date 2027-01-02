import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { amountToCents, formatMoney } from '../../utils/money.js';
import { resolveMonth } from '../../utils/dates.js';
import { resolveCategoryId } from '../../utils/resolvers.js';
import type { BudgetMonth, BudgetMonthGroup, BudgetMonthCategory } from '../../types.js';
import { describeError } from '../../utils/errors.js';
import { queueBudgetWrite, readBack } from '../../utils/budget-writes.js';
import { syncNow } from '../../utils/sync-clock.js';

/**
 * Set a category's budgeted amount, absolutely or by adding to it.
 *
 * Absolute was the only mode, and it turned every ordinary adjustment into
 * arithmetic the caller had to do first. The example in #84, assigning
 * envelopes from a bonus, is exact: a category carrying 4,250.00 forward with
 * 18,795.50 spent sits at -14,545.50, so reaching a balance of 10,000.00 means
 * budgeting 24,545.50. Measured against the engine, that is the right figure
 * and the balance lands on 10,000.00. It is also a number produced to reach a
 * number: nothing about 24,545.50 shows it was computed wrongly, and a wrong
 * one corrupts the month quietly.
 *
 * `mode: "delta"` reads the figure and adds to it, so the caller can say what
 * they mean, which is almost always "put 10,000 more into this envelope".
 * Measured: +10,000.00 moved the balance from -14,545.50 to -4,545.50, and a
 * negative delta moved it back down by exactly its size.
 *
 * ## The delta is a read and then a write, so it is serialised
 *
 * There is no engine handler that adds to a budget figure, so this reads the
 * current value and writes the sum. Two deltas at once each read before either
 * wrote, and the second overwrote the first: measured, two of +1,000.00 against
 * an empty category left 1,000.00 rather than 2,000.00.
 *
 * An earlier version of this said the reply made that visible, since it prints
 * the figure read and the figure written. Measured, it does not: both replies
 * said `Old: 0.00 | New: 1,000.00`, each correct about itself, and nothing in
 * either showed the other had been lost. Only re-reading the budget showed it.
 *
 * So the read-add-write goes through a queue and calls in this process apply
 * one after another. That queue is shared with `transfer_between_categories`,
 * which reads and writes the same figures: `budget-writes.ts` says why. `budget/transfer-available` was measured as an
 * alternative, because the engine serialises its own mutators and two of those
 * in parallel do add up. It is not usable: it clamps silently, with
 * `max(min(amount, leftover), 0)`, so -500.00 against 1,000.00 changed nothing
 * and +999,999.99 against a pool of 10,000.00 moved 10,000.00, neither raising
 * an error.
 *
 * Between processes this is still open, and it is the shape of #111. A queue
 * here cannot see another process and nothing in this server can.
 *
 * An absolute set has nothing of its own to lose, since it reads nothing, and
 * it queues all the same: it writes the figure the others read, so outside the
 * queue it lands in the middle of someone else's read and write. Which call
 * wins is unchanged, it is the order they arrived in.
 */

/** The category as the month shows it. */
function find(budget: BudgetMonth, id: string): BudgetMonthCategory | undefined {
  return (budget.categoryGroups as BudgetMonthGroup[])
    .flatMap((group) => group.categories ?? [])
    .find((category) => category.id === id);
}

export function registerUpdateBudgetAmount(server: Registrar): void {
  server.tool(
    'update_budget_amount',
    'Set the budgeted amount for a category in a specific month, or add to it with mode: "delta".',
    {
      category: z.string().describe('Category name or ID'),
      amount: z
        .number()
        .describe(
          'Human-readable amount, e.g., 5000.00. With mode "absolute" this is the new budgeted figure; with mode "delta" it is added to what is already there, and may be negative.',
        ),
      month: z
        .string()
        .optional()
        .describe('Month (YYYY-MM or natural language). Defaults to current month.'),
      mode: z
        .enum(['absolute', 'delta'])
        .optional()
        .describe(
          'How to apply the amount. "absolute" (default) sets the budgeted figure. "delta" adds to it, which is what an ordinary adjustment is: putting more into an envelope rather than working out what the total should become.',
        ),
    },
    { title: 'Set budgeted amount', readOnlyHint: false, idempotentHint: false },
    async ({ category, amount, month: monthInput, mode }) => {
      try {
        await ensureConnection();

        const categoryId = await resolveCategoryId(category);
        const month = resolveMonth(monthInput);
        const inputCents = amountToCents(amount);
        const isDelta = mode === 'delta';

        // Everything from the read to the write, so the queue can hold it all.
        const run = async (): Promise<string> => {
        // Get old value
        const budget = (await api.getBudgetMonth(month)) as unknown as BudgetMonth;
        const before = find(budget, categoryId);
        const catName = before?.name ?? category;
        const previous = before?.budgeted;

        // An income category comes back with `budgeted` undefined, and one
        // moved into a spending group with null. Actual takes a figure for
        // either without an error and shows none. In a tracking budget they do
        // have one, so the figure is what is asked about and not the kind.
        if (typeof previous !== 'number' || !Number.isFinite(previous)) {
          throw new Error(
            `"${catName}" has no budgeted figure in ${month}, so nothing was changed. Actual ` +
              'does not budget income categories, except in a tracking budget.',
          );
        }

        const amountCents = isDelta ? previous + inputCents : inputCents;

        await api.setBudgetAmount(month, categoryId, amountCents);
        await syncNow();

        // Read back: Actual gives no error for a figure it does not keep.
        const sent = `${catName} in ${month}: ${formatMoney(previous)} -> ${formatMoney(amountCents)}.`;
        const after = find(await readBack(month, sent), categoryId)?.budgeted;
        if (after !== amountCents) {
          throw new Error(
            `${formatMoney(amountCents)} was sent for ${catName} in ${month}, and the budget ` +
              `shows ${typeof after === 'number' ? formatMoney(after) : 'no figure'}. It was ` +
              `${formatMoney(previous)} before. Check it in Actual before trying again.`,
          );
        }

        return [
          `Budget updated for ${catName} in ${month}:`,
          `  Old: ${formatMoney(previous)}`,
          `  New: ${formatMoney(amountCents)}`,
          `  Change: ${formatMoney(amountCents - previous)}`,
          ...(isDelta
            ? [
                '',
                `Added ${formatMoney(inputCents)} to what was there, rather than setting it.`,
              ]
            : []),
        ].join('\n');
        };

        // Both modes queue. The delta needs it for itself: it reads, adds
        // and writes. The absolute set has nothing of its own to lose, and
        // it was left out for that reason until it was looked at from the
        // other side: it writes the same figure a delta and a
        // `transfer_between_categories` read, so outside the queue it can
        // land in the middle of someone else's read and write, and be the
        // one that disappears. An absolute arriving first still wins, which
        // is what setting a figure outright means; what changes is that the
        // calls take turns.
        const text = await queueBudgetWrite(run);
        return { content: [{ type: 'text', text }] };
      } catch (error) {
        const message = describeError(error);
        return {
          content: [{ type: 'text', text: `Error: ${message}` }],
          isError: true,
        };
      }
    },
  );
}
