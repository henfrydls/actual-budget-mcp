import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import { ensureConnection } from '../../connection.js';
import { formatMoney } from '../../utils/money.js';
import { resolveMonth, getMonthRange } from '../../utils/dates.js';
import { sectionHeader, formatTable, formatPercent } from '../../utils/formatters.js';
import { describeError } from '../../utils/errors.js';
import {
  firstMonthWith,
  hasEnded,
  missingNote,
  monthsToAverage,
  noAverageNote,
  notEndedNote,
  readWindow,
  startsLaterNote,
} from '../../utils/budget-month.js';
import { totalsWithMisfiledIncome } from '../../utils/income.js';

export function registerMonthlySummary(server: Registrar): void {
  server.tool(
    'monthly_summary',
    'Monthly financial summary showing income, expenses, savings, and savings rate across multiple months. Great for seeing trends in your overall financial health.',
    {
      months: z
        .number()
        .optional()
        .default(3)
        .describe('Number of months to show (default 3)'),
    },
    { title: 'Monthly summary', readOnlyHint: true },
    async ({ months: monthCount }) => {
      try {
        await ensureConnection();
        if (!Number.isInteger(monthCount) || monthCount < 1) {
          throw new Error(
            `months must be a whole number of at least 1. Got ${monthCount}. There is no upper limit.`,
          );
        }
        const currentMonth = resolveMonth();
        const { present, missing } = await readWindow(getMonthRange(currentMonth, monthCount));

        const months = present.map((p) => p.month);
        const first = await firstMonthWith({ 'account.offbudget': false });
        const averaged = monthsToAverage(months, first);

        const lines: string[] = [
          sectionHeader(`Monthly Summary (${monthCount} months)`),
          '',
        ];

        const headers = ['Month', 'Income', 'Expenses', 'Savings', 'Rate'];
        const rows: string[][] = [];
        let totalIncome = 0;
        let totalExpenses = 0;

        for (const { month, budget } of present) {
          const { income, spent } = totalsWithMisfiledIncome(budget); // spent is negative
          const savings = income + spent;
          const rate = income !== 0 ? (savings / Math.abs(income)) * 100 : 0;

          if (averaged.includes(month)) {
            totalIncome += income;
            totalExpenses += spent;
          }

          rows.push([
            hasEnded(month) ? month : `${month} (in progress)`,
            formatMoney(income),
            formatMoney(spent),
            formatMoney(savings),
            formatPercent(rate),
          ]);
        }

        lines.push(formatTable(headers, rows, ['left', 'right', 'right', 'right', 'right']));

        const totalSavings = totalIncome + totalExpenses;
        const avgRate = totalIncome !== 0 ? (totalSavings / Math.abs(totalIncome)) * 100 : 0;

        lines.push('');
        const count = averaged.length;
        if (count > 0) {
          lines.push(`Average Income:   ${formatMoney(Math.round(totalIncome / count))}`);
          lines.push(`Average Expenses: ${formatMoney(Math.round(totalExpenses / count))}`);
          lines.push(`Average Savings:  ${formatMoney(Math.round(totalSavings / count))}`);
          lines.push(`Overall Rate:     ${formatPercent(avgRate)}`);
          lines.push(...notEndedNote(months), ...startsLaterNote(months, averaged));
        } else {
          lines.push(noAverageNote(months, first));
        }
        lines.push(...missingNote(missing));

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
