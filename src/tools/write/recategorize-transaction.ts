import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { formatMoney } from '../../utils/money.js';
import { resolveCategoryId } from '../../utils/resolvers.js';
import { describeError } from '../../utils/errors.js';
import { requireTransaction, updatePreservingChildAmount } from '../../utils/transactions.js';
import { queueTransactionWrite } from '../../utils/transaction-writes.js';
import { syncNow } from '../../utils/sync-clock.js';
import { requireCategoryKept } from '../../utils/kept-category.js';

export function registerRecategorizeTransaction(server: Registrar): void {
  server.tool(
    'recategorize_transaction',
    'Set the category of one existing transaction, replacing any it has. To remove the category or change anything else, use update_transaction.',
    {
      transaction_id: z.string().describe('Transaction ID'),
      category: z
        .string()
        .describe(
          'New category name or ID. To remove the category instead, use update_transaction ' +
            'with category: null.',
        ),
    },
    { title: 'Recategorize transaction', readOnlyHint: false, idempotentHint: true },
    async ({ transaction_id, category }) =>
      // Serialised with every other transaction write, so two calls
      // sent without awaiting the first cannot read each other half
      // done (#111).
      queueTransactionWrite(async () => {
      try {
        await ensureConnection();

        const categoryId = await resolveCategoryId(category);

        // Get category name for confirmation
        const categories = await api.getCategories();
        const catEntity = categories.find((c) => c.id === categoryId);
        const catName = catEntity?.name || category;

        await requireTransaction(transaction_id, 'updated');
        await requireCategoryKept(transaction_id, 'set');

        // #44: routed through the guard so recategorizing a split child does
        // not reset its amount to 0 and unbalance the parent.
        await updatePreservingChildAmount(transaction_id, { category: categoryId });
        await syncNow();

        return {
          content: [
            {
              type: 'text',
              text: `Transaction ${transaction_id} recategorized to: ${catName}`,
            },
          ],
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
