import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { resolveCategoryId } from '../../utils/resolvers.js';
import { describeError } from '../../utils/errors.js';
import { deletionReply, requireConfirmation, type DeletionOutcome } from '../../utils/confirm.js';
import { queueTransactionWrite } from '../../utils/transaction-writes.js';
import { queueBudgetWrite } from '../../utils/budget-writes.js';
import { countWithCategory } from '../../utils/affected-transactions.js';
import { syncNow } from '../../utils/sync-clock.js';

export interface DeleteCategoryInput {
  category: string;
  transfer_to?: string;
  confirm?: boolean;
  confirm_name?: string;
}

/**
 * Delete a category, behind the shared confirmation guard.
 *
 * Actual removes the category's budget and rollover history along with it, and
 * cannot restore either. That loss is invisible at the moment of deletion and
 * usually surfaces months later, so it is worth a deliberate second call.
 */
export async function deleteCategoryGuarded(
  input: DeleteCategoryInput,
): Promise<DeletionOutcome> {
  await ensureConnection();
  const categoryId = await resolveCategoryId(input.category);

  const categories = await api.getCategories();
  const cat = categories.find((c) => c.id === categoryId);
  const catName = cat?.name || input.category;

  const transferId = 
    input.transfer_to === undefined ? undefined : await resolveCategoryId(input.transfer_to);
  const transferCat = transferId ? categories.find((c) => c.id === transferId) : undefined;
  // Neither Actual nor anything here compared the two, and moving them to the
  // category that is going left them with none.
  if (transferId === categoryId) {
    throw new Error(
      `transfer_to is "${catName}" itself, which is the category being deleted. Pass another ` +
        'one. Nothing was deleted.',
    );
  }
  // Actual refuses this one, and only once it is confirmed.
  if (transferCat && Boolean(transferCat.is_income) !== Boolean(cat?.is_income)) {
    const kind = (c: typeof cat) => (c?.is_income ? 'income' : 'spending');
    throw new Error(
      `"${catName}" is a category for ${kind(cat)} and "${transferCat.name}" is for ` +
        `${kind(transferCat)}, and Actual does not move transactions between the two. Pass ` +
        'another one of the same kind. Nothing was deleted.',
    );
  }
  const { total, parts } = await countWithCategory(categoryId);
  const inSplits =
    parts === 0 ? '' : parts === total ? ', all of them parts of splits' : `, ${parts} of them parts of splits`;

  const confirmation = requireConfirmation({
    losing: { key: `category ${categoryId}`, facts: { total, parts }, choice: transferId },
    subject: `Category: ${catName}`,
    losses: [
      `  Transactions: ${total}${inSplits}${
        transferCat ? ` (moved to ${transferCat.name})` : ' (left uncategorised)'
      }`,
      '',
      "This also destroys the category's budget and rollover history, which",
      'Actual cannot restore. The loss usually surfaces months later.',
    ],
    alternative: input.transfer_to
      ? undefined
      : 'Pass transfer_to with another category to keep the transactions categorised.',
    confirmName: catName,
    input,
  });

  if (!confirmation.confirmed) {
    return { deleted: false, preview: true, lines: confirmation.lines };
  }

  await api.deleteCategory(categoryId, transferId);
  await syncNow();

  const lines = [`Category "${catName}" deleted.`];
  if (transferCat) {
    lines.push(`Transactions transferred to: ${transferCat.name}`);
  }
  return { deleted: true, lines };
}

export function registerDeleteCategory(server: Registrar): void {
  server.tool(
    'delete_category',
    'Delete a budget category. Destructive and irreversible: the first call only previews, ' +
      "and deleting requires confirm: true plus confirm_name set to the category's exact name. " +
      'Deleting a category also destroys its budget and rollover history; pass transfer_to to ' +
      'keep its transactions categorised.',
    {
      category: z.string().describe('Category name or ID to delete'),
      transfer_to: z
        .string()
        .optional()
        .describe('Category name or ID to transfer existing transactions to'),
      confirm: z
        .boolean()
        .optional()
        .describe('Must be true to delete. Without it, the tool only previews.'),
      confirm_name: z
        .string()
        .optional()
        .describe("The category's exact name, echoed back as a safeguard."),
    },
    { title: 'Delete category', readOnlyHint: false, destructiveHint: true },
    async input =>
      // With `transfer_to` this recategorises rows in bulk, which is a write
      // to the transactions table (#111). It also adds the budgeted amounts to
      // the destination, which a delta running at the same time would undo.
      queueTransactionWrite(() => queueBudgetWrite(async () => {
      try {
        return deletionReply(await deleteCategoryGuarded(input));
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Error: ${describeError(error)}` }],
          isError: true,
        };
      }
      }),
    ),
  );
}
