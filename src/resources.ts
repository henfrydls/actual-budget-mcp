import type { McpServer } from '@modelcontextprotocol/server';
import { sdkRegistrar, type Registrar } from './utils/registrar.js';
import * as api from '@actual-app/api';
import { ensureConnection } from './connection.js';
import {
  countHidden,
  groupsWithCategories,
  inHiddenGroup,
  notListedLine,
  type CategoryRow,
  type GroupRow,
} from './utils/hidden-categories.js';
import { formatMoney } from './utils/money.js';
import { withReadSync } from './utils/read-sync.js';
import { withInFlight } from './utils/in-flight.js';
import { servesManyBudgets } from './utils/budgets.js';
import { describeError } from './utils/errors.js';

/**
 * A resource read whose failure is described before it leaves (#275).
 *
 * These had no catch at all, and the SDK serialises whatever is thrown, so
 * the one text in this server that never went through `describeError` was
 * the one a resource failed with. `ensureConnection` names the address it
 * could not reach, and with credentials in that address the reply carried
 * the password. The comment in `errors.ts` saying every description comes
 * through there was simply not true of these three.
 */
async function described<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw new Error(describeError(error));
  }
}

export function registerAllResources(rawServer: McpServer | Registrar): void {
  // Not when this server serves more than one budget (#229). A resource is
  // a URI and nothing else: `actual://accounts` does not say which budget
  // its accounts are in, and there is no argument to put one in. Registered
  // anyway, every one of these would open a budget here in the front end,
  // sync it, and answer about ACTUAL_BUDGET_ID whichever budget the caller
  // had in mind -- a second, quieter answer that contradicts the tools.
  // So the tools are the one way to ask, and they take `budget_id`.
  if (servesManyBudgets()) return;

  // Resources are reads, so they pull the server's changes first and carry the
  // same staleness notice the read tools do (#126). They were missed the first
  // time round: `actual://accounts` went on serving balances from a copy that
  // was behind while every tool had stopped doing it, which is worse than
  // before, because now only one of the two ways of asking is honest.
  // And through the in-flight counter, outside it: a resource read is work
  // this server is in the middle of, and one that arrives while it is
  // leaving must not reach a budget being closed (#219).
  const server = withInFlight(withReadSync(sdkRegistrar(rawServer)));

  server.resource(
    'accounts',
    'actual://accounts',
    {
      description: 'List of all budget accounts with current balances',
      mimeType: 'text/plain',
    },
    async () =>
      described(async () => {
        await ensureConnection();
        const accounts = await api.getAccounts();

        const lines: string[] = ['Accounts:'];
        for (const a of accounts) {
          if (a.closed) continue;
          const balance = await api.getAccountBalance(a.id);
          const type = a.offbudget ? 'off-budget' : 'on-budget';
          lines.push(`  ${a.name} (${a.id}) [${type}]: ${formatMoney(balance)}`);
        }

        return {
          contents: [
            {
              uri: 'actual://accounts',
              text: lines.join('\n'),
              mimeType: 'text/plain',
            },
          ],
        };
      }),
  );

  server.resource(
    'categories',
    'actual://categories',
    {
      description: 'All category groups and categories with IDs',
      mimeType: 'text/plain',
    },
    async () =>
      described(async () => {
        await ensureConnection();
        const groups = (await api.getCategoryGroups()) as unknown as GroupRow[];
        const categories = (await api.getCategories()) as unknown as CategoryRow[];

        // The same rule `get_categories` applies, from the same place (#248).
        // This listed a category whose group is hidden, which the app does not
        // show and the tool had just said it was leaving out: two ways of
        // asking the same question, answering differently.
        //
        // A resource takes no arguments, so there is nothing here to pass to
        // see them. The line says which way of asking has one.
        const groupById = new Map(groups.map((g) => [g.id, g]));
        const { own, byGroup } = countHidden(categories, groupById);
        // The same rule as the tool, from the same place (#283): a group
        // with no categories at all is listed and marked, and one whose
        // categories are all hidden stays out, which the closing line covers.
        const withAny = groupsWithCategories(categories);

        const lines: string[] = ['Categories:'];
        for (const group of groups) {
          const groupCats = categories.filter(
            (c) => c.group_id === group.id && !c.hidden && !inHiddenGroup(c, groupById),
          );
          const empty = !withAny.has(group.id);
          if (groupCats.length === 0 && !empty) continue;

          lines.push(
            `  ${group.name} (${group.id})${group.is_income ? ' [Income]' : ''}` +
              `${empty ? '  [empty]' : ''}`,
          );
          for (const cat of groupCats) {
            lines.push(`    ${cat.name} (${cat.id})`);
          }
        }

        const left = notListedLine(
          own,
          byGroup,
          'Ask get_categories with include_hidden: true to see them.',
        );
        if (left !== undefined) lines.push(left);

        return {
          contents: [
            {
              uri: 'actual://categories',
              text: lines.join('\n'),
              mimeType: 'text/plain',
            },
          ],
        };
      }),
  );

  server.resource(
    'payees',
    'actual://payees',
    {
      description: 'All payees in the budget',
      mimeType: 'text/plain',
    },
    async () =>
      described(async () => {
        await ensureConnection();
        const payees = await api.getPayees();
        const regular = payees
          .filter((p) => !p.name.startsWith('Transfer:') && p.name !== '')
          .sort((a, b) => a.name.localeCompare(b.name));

        const lines: string[] = [`Payees (${regular.length}):`];
        for (const p of regular) {
          lines.push(`  ${p.name} (${p.id})`);
        }

        return {
          contents: [
            {
              uri: 'actual://payees',
              text: lines.join('\n'),
              mimeType: 'text/plain',
            },
          ],
        };
      }),
  );
}
