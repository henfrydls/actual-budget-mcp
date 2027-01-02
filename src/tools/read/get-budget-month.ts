import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { formatMoney } from '../../utils/money.js';
import { resolveMonth } from '../../utils/dates.js';
import { sectionHeader } from '../../utils/formatters.js';
import type { BudgetMonth, BudgetMonthGroup } from '../../types.js';
import { describeError } from '../../utils/errors.js';
import { findSpendingDivergences, describeDivergences } from '../../utils/budget-crosscheck.js';
import { isIncome, totalsWithMisfiledIncome } from '../../utils/income.js';

export function registerGetBudgetMonth(server: Registrar): void {
  server.tool(
    'get_budget_month',
    'Get the budget for a specific month showing all category groups, their categories with budgeted amounts, actual spending, and remaining balance. Also shows the to-be-budgeted amount.',
    {
      month: z
        .string()
        .optional()
        .describe(
          'Month in YYYY-MM format, or natural language like "this month", "last month", "January 2025". Defaults to current month.',
        ),
    },
    { title: 'Budget for one month', readOnlyHint: true },
    async ({ month: monthInput }) => {
      try {
        await ensureConnection();
        const month = resolveMonth(monthInput);
        const budget = (await api.getBudgetMonth(month)) as unknown as BudgetMonth;

        const { income, spent } = totalsWithMisfiledIncome(budget);
        const lines: string[] = [
          sectionHeader(`Budget: ${month}`),
          `To Be Budgeted: ${formatMoney(budget.toBudget)}`,
          // Only when there is some (#265). `hold_for_next_month` can set it
          // aside and nothing that reads a month showed it, so the figure
          // existed in one reply and nowhere else. A zero line in every month
          // would be noise in the one place people read first.
          ...(budget.forNextMonth ? [`Held for next month: ${formatMoney(budget.forNextMonth)}`] : []),
          `Total Income: ${formatMoney(income)}`,
          `Total Budgeted: ${formatMoney(budget.totalBudgeted)}`,
          `Total Spent: ${formatMoney(spent)}`,
          `Total Balance: ${formatMoney(budget.totalBalance)}`,
          '',
        ];

        for (const group of budget.categoryGroups as BudgetMonthGroup[]) {
          if (group.is_income) continue;
          if (!group.categories || group.categories.length === 0) continue;

          let groupBudgeted = 0;
          let groupSpent = 0;
          let groupBalance = 0;

          lines.push(group.name);

          for (const cat of group.categories) {
            // Its own flag, not the group's. An income category dragged into a
            // spending group keeps it, and the engine still reports its figures
            // here, so without this its salary lands in the group's spending.
            if (isIncome(group, cat)) continue;
            groupBudgeted += cat.budgeted;
            groupSpent += cat.spent;
            groupBalance += cat.balance;

            const budgetedStr = formatMoney(cat.budgeted).padStart(12);
            const spentStr = formatMoney(cat.spent).padStart(12);
            const balanceStr = formatMoney(cat.balance).padStart(12);

            lines.push(
              `  ${cat.name.padEnd(25)} Budgeted: ${budgetedStr}  Spent: ${spentStr}  Balance: ${balanceStr}`,
            );
          }

          lines.push(
            `  ${'Group Total'.padEnd(25)} Budgeted: ${formatMoney(groupBudgeted).padStart(12)}  Spent: ${formatMoney(groupSpent).padStart(12)}  Balance: ${formatMoney(groupBalance).padStart(12)}`,
          );
          lines.push('');
        }

        // #80: the budget module has reported a month at less than a third of
        // real spending and said nothing about it. The transactions are right
        // there and summing them is cheap, so the answer can carry its own
        // check rather than leaving the reader to discover it three
        // contradictions later.
        //
        // A failure here must never cost the caller the figures they asked
        // for: the check is an extra, not a precondition.
        try {
          const divergences = await findSpendingDivergences(
            month,
            budget.categoryGroups as BudgetMonthGroup[],
          );
          lines.push(...describeDivergences(divergences));
        } catch (crossCheckError) {
          // The reason matters: a check that is permanently broken would
          // otherwise be invisible, and this note would look like a quirk.
          lines.push(
            '',
            'Note: could not cross-check these figures against the transactions,',
            'so they are reported as the budget module gave them.',
            `Reason: ${describeError(crossCheckError)}`,
          );
        }

        return { content: [{ type: 'text', text: lines.join('\n') }] };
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
