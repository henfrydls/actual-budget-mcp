import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { formatMoney } from '../../utils/money.js';
import { sectionHeader } from '../../utils/formatters.js';
import { describeError } from '../../utils/errors.js';
import { formatDate } from '../../utils/dates.js';

// api.getAccountBalance sums only transactions dated on or before the cutoff,
// defaulting to "today" when no cutoff is given — which silently drops
// future-dated transactions from the reported balance (#21). A far-future
// cutoff yields the full account balance, matching what Actual shows.
const FULL_BALANCE_CUTOFF = new Date('9999-12-31');

/**
 * What the bank said each synced account holds, as a line under the account
 * (#299).
 *
 * `balance_current` is the figure the provider sent with a bank sync, stored
 * with two implied decimals like every other amount. Measured against the
 * engine with a SimpleFIN link: it is null when the account is linked, set
 * from the second sync on, and null again when it is unlinked. GoCardless
 * never sends it on those syncs, so its accounts have none. No line is
 * printed for a null: there is nothing to compare.
 *
 * The date is when the account last synced and is worded as that, not as the
 * date of the figure. A sync that brings no balance moves the date and leaves
 * the figure where it was.
 */
async function bankReportedLines(
  accounts: Array<{ id: string; balance_current?: number | null }>,
): Promise<Map<string, string>> {
  const reported = accounts.filter(
    (a): a is { id: string; balance_current: number } => typeof a.balance_current === 'number',
  );
  if (reported.length === 0) return new Map();

  const result = await api.runQuery(
    api
      .q('accounts')
      .filter({ id: { $oneof: reported.map((a) => a.id) } })
      .select(['id', 'last_sync']),
  );
  const rows = ((result as { data?: unknown } | undefined)?.data ?? []) as Array<{
    id: string;
    last_sync: string | null;
  }>;
  // Milliseconds since 1970, as text.
  const syncedAt = new Map(rows.map((r) => [r.id, new Date(Number(r.last_sync ?? NaN))]));

  return new Map(
    reported.map(({ id, balance_current }) => {
      const at = syncedAt.get(id);
      const when = at && !Number.isNaN(at.getTime()) ? `, last synced ${formatDate(at)}` : '';
      return [id, `    bank reported ${formatMoney(balance_current)}${when}`];
    }),
  );
}

/**
 * Build the accounts report (names, balances, on/off-budget grouping). Returns
 * the formatted text.
 */
export async function getAccountsReport(): Promise<string> {
  await ensureConnection();
  const accounts = await api.getAccounts();

  const onBudget = accounts.filter((a) => !a.closed && !a.offbudget);
  const offBudget = accounts.filter((a) => !a.closed && a.offbudget);

  const bankReported = await bankReportedLines([...onBudget, ...offBudget]);

  const lines: string[] = [sectionHeader('Accounts'), ''];

  let totalOnBudget = 0;
  if (onBudget.length > 0) {
    lines.push('On-Budget:');
    for (const account of onBudget) {
      const balance = await api.getAccountBalance(account.id, FULL_BALANCE_CUTOFF);
      totalOnBudget += balance;
      lines.push(`  ${account.name}: ${formatMoney(balance)}`);
      const reported = bankReported.get(account.id);
      if (reported) lines.push(reported);
    }
    lines.push('');
  }

  let totalOffBudget = 0;
  if (offBudget.length > 0) {
    lines.push('Off-Budget:');
    for (const account of offBudget) {
      const balance = await api.getAccountBalance(account.id, FULL_BALANCE_CUTOFF);
      totalOffBudget += balance;
      lines.push(`  ${account.name}: ${formatMoney(balance)}`);
      const reported = bankReported.get(account.id);
      if (reported) lines.push(reported);
    }
    lines.push('');
  }

  lines.push(`Total on-budget: ${formatMoney(totalOnBudget)}`);
  lines.push(`Total off-budget: ${formatMoney(totalOffBudget)}`);

  if (bankReported.size > 0) {
    lines.push(
      '',
      '"Bank reported" is the last balance the bank sync provider sent, not a live one. It can ' +
        'differ from the balance here because of pending transactions or rows added since, not ' +
        'only because one is missing or repeated.',
    );
  }

  return lines.join('\n');
}

export function registerListAccounts(server: McpServer): void {
  server.tool(
    'list_accounts',
    'List all open accounts with their current balances, grouped into on-budget and off-budget. ' +
      'An account linked to a bank also shows the last balance its sync provider reported, when ' +
      'it sent one. That figure is as old as the sync that brought it, not a live balance.',
    {},
    { title: 'List accounts', readOnlyHint: true },
    async () => {
      try {
        const text = await getAccountsReport();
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
