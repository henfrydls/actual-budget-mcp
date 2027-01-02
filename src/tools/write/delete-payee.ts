import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { mergePayeeGuarded } from '../../utils/payee-merge.js';
import { resolvePayeeId } from '../../utils/resolvers.js';
import { describeError } from '../../utils/errors.js';
import { deletionReply, requireConfirmation, type DeletionOutcome } from '../../utils/confirm.js';
import { queueTransactionWrite } from '../../utils/transaction-writes.js';
import { countWithPayee } from '../../utils/affected-transactions.js';
import { syncNow } from '../../utils/sync-clock.js';

export interface DeletePayeeInput {
  payee: string;
  merge_into?: string;
  confirm?: boolean;
  confirm_name?: string;
}

/**
 * Delete a payee, behind the shared confirmation guard.
 *
 * The transactions survive with their amounts intact, but they lose the payee,
 * which is often the only human-readable trace of what a line item was. The
 * preview reports how many are affected before that happens.
 */
export async function deletePayeeGuarded(
  input: DeletePayeeInput,
): Promise<DeletionOutcome> {
  await ensureConnection();
  if (input.merge_into !== undefined) {
    return await mergePayeeGuarded({ ...input, merge_into: input.merge_into });
  }
  const payeeId = await resolvePayeeId(input.payee);

  const payees = await api.getPayees();
  const found = payees.find((x) => x.id === payeeId);
  const payeeName = found?.name || input.payee;

  // Measured: Actual leaves this one where it is and answers nothing, so the
  // reply said "deleted" about a payee that was still there.
  if (found?.transfer_acct) {
    throw new Error(
      `"${payeeName}" is the payee that stands for your account of that name. Actual uses it for ` +
        'transfers, and it cannot be deleted on its own, so nothing was deleted.',
    );
  }

  const affected = await countWithPayee(payeeId);
  // Measured: they stay, with no payee.
  const schedules = (
    (await api.getSchedules()) as Array<{ id: string; name?: string | null; payee?: string | null }>
  ).filter((s) => s.payee === payeeId);

  const confirmation = requireConfirmation({
    losing: {
      key: `payee ${payeeId}`,
      facts: { affected, schedules: schedules.map((s) => s.id).sort() },
    },
    subject: `Payee: ${payeeName}`,
    losses: [
      `  Transactions referencing it: ${affected} (they keep their amounts but lose the payee)`,
      ...(schedules.length === 0
        ? []
        : [
            `  Scheduled payments that lose it too: ${schedules.length}`,
            ...schedules.map((s) => `    - ${s.name ?? `(unnamed, ${s.id})`}`),
            '  To keep them as they are, merge this payee into another one with merge_into.',
          ]),
    ],
    confirmName: payeeName,
    input,
  });

  if (!confirmation.confirmed) {
    return { deleted: false, preview: true, lines: confirmation.lines };
  }

  await api.deletePayee(payeeId);
  await syncNow();

  // Read back, because Actual says nothing when it does not delete one. A read
  // that fails is not a delete that failed.
  const left = await api.getPayees().catch(() => null);
  if (left === null) {
    return {
      deleted: true,
      lines: [`Payee "${payeeName}" was sent for deletion, but the payees could not be read to check it.`],
    };
  }
  if (left.some((x) => x.id === payeeId)) {
    return {
      deleted: false,
      lines: [`Payee "${payeeName}" could not be deleted: it is still in the budget.`],
    };
  }
  return { deleted: true, lines: [`Payee "${payeeName}" deleted.`] };
}

export function registerDeletePayee(server: Registrar): void {
  server.tool(
    'delete_payee',
    'Delete a payee, or merge it into another one with merge_into, which gets its transactions, ' +
      'rules and schedules. Destructive and irreversible: the first call only previews, and ' +
      "going ahead requires confirm: true plus confirm_name set to the payee's exact name.",
    {
      payee: z.string().describe('Payee name or ID to delete'),
      merge_into: z.string().optional().describe('Merge it into this payee: name or ID of the one that stays'),
      confirm: z
        .boolean()
        .optional()
        .describe('Must be true to delete. Without it, the tool only previews.'),
      confirm_name: z
        .string()
        .optional()
        .describe("The payee's exact name, echoed back as a safeguard."),
    },
    { title: 'Delete or merge payee', readOnlyHint: false, destructiveHint: true },
    async input =>
      // Deleting a payee rewrites the transactions that referenced it (#111).
      queueTransactionWrite(async () => {
      try {
        return deletionReply(await deletePayeeGuarded(input));
      } catch (error) {
        return {
          content: [{ type: 'text' as const, text: `Error: ${describeError(error)}` }],
          isError: true,
        };
      }
      },
    ),
  );
}
