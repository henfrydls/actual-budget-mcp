import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { resolveAccountId } from '../../utils/resolvers.js';
import { describeError } from '../../utils/errors.js';
import { queueTransactionWrite } from '../../utils/transaction-writes.js';
import { syncNow } from '../../utils/sync-clock.js';
import {
  describeEachSync,
  describeSync,
  linkedAccounts,
  syncEachAccount,
} from '../../utils/bank-sync-report.js';

export function registerRunBankSync(server: McpServer): void {
  server.tool(
    'run_bank_sync',
    'Sync bank transactions from linked accounts (GoCardless/SimpleFIN). Syncs a specific account, or all linked accounts if none is specified; then it keeps going past an account that fails and reports each account, with the provider error for the ones that failed.',
    {
      account: z
        .string()
        .optional()
        .describe('Account name or ID to sync. If omitted, syncs all linked accounts.'),
    },
    { title: 'Sync with bank', readOnlyHint: false },
    async ({ account }) =>
      // Queued with every other transaction write. A bank sync imports rows,
      // so a create running beside it checks for duplicates against a table
      // being filled underneath it — the /actualiza case. It can take a while,
      // and other writes wait: that is the point, since writing transactions
      // while the bank's are arriving is what duplicates them (#111).
      queueTransactionWrite(async () => {
      try {
        await ensureConnection();

        const accounts = await api.getAccounts();
        const linked = await linkedAccounts();

        if (account) {
          const accountId = await resolveAccountId(account);
          const acct = accounts.find((a) => a.id === accountId);
          const name = acct?.name || accountId;
          const target = linked.find((a) => a.id === accountId);

          if (!target) {
            return {
              content: [
                {
                  type: 'text',
                  text: `${name} is not linked to a bank provider. Nothing was synced.`,
                },
              ],
            };
          }

          const [result] = await syncEachAccount([target]);
          await syncNow();

          if (result.error !== undefined) {
            return {
              content: [{ type: 'text', text: `Bank sync failed for ${name}. ${result.error}` }],
              isError: true,
            };
          }
          return {
            content: [
              {
                type: 'text',
                text: [
                  `Bank sync completed for: ${name}`,
                  ...(await describeSync(result.outcome, accounts)),
                ].join('\n'),
              },
            ],
          };
        }

        // No account given: every linked one, past any that fail (#300).
        if (linked.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: 'No accounts are linked to a bank provider. Nothing was synced.',
              },
            ],
          };
        }

        const synced = await syncEachAccount(linked);
        await syncNow();

        return {
          content: [{ type: 'text', text: (await describeEachSync(synced, accounts)).join('\n') }],
          // An error only when nothing worked. A partial result is a result,
          // and the failed accounts are named in it.
          ...(synced.every((s) => s.error !== undefined) ? { isError: true } : {}),
        };
      } catch (error) {
        const message = describeError(error);

        if (message.includes('not linked') || message.includes('no bank')) {
          return {
            content: [
              {
                type: 'text',
                text: `Bank sync failed: ${message}. Make sure your accounts are linked to a bank provider (GoCardless or SimpleFIN) in Actual Budget settings.`,
              },
            ],
            isError: true,
          };
        }

        return {
          content: [{ type: 'text', text: `Error: ${message}` }],
          isError: true,
        };
      }
      },
    ),
  );
}
