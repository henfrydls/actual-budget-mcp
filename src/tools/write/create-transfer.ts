import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { amountToCents, formatMoney } from '../../utils/money.js';
import { resolveDate } from '../../utils/dates.js';
import { resolveAccountId } from '../../utils/resolvers.js';
import { describeError } from '../../utils/errors.js';
import { needsChecking, verifyFailedWrite, WriteReportedError } from '../../utils/write-outcome.js';
import {
  newWriteMarker,
  findByMarker,
  findSavedRow,
  findSavedParts,
  corroborateAbsence,
  type SavedRow,
} from '../../utils/write-marker.js';
import {
  clearMatchingRows,
  describeCleared,
  readTransferCleared,
} from '../../utils/transfer-cleared.js';
import { queueTransactionWrite } from '../../utils/transaction-writes.js';
import {
  findPossibleDuplicates,
  describePossibleDuplicates,
  findUnlinkedCounterpart,
  describeCounterpartClash,
  describeSourceClash,
} from '../../utils/duplicate-check.js';
import { syncNow } from '../../utils/sync-clock.js';

export function registerCreateTransfer(server: Registrar): void {
  server.tool(
    'create_transfer',
    'Move money between two accounts: a transaction out of from_account and the linked one into to_account. ' +
      'Do not record either side with create_transaction as well. If the same transfer is already there on that date, nothing is created and the existing one is returned. ' +
      'It sets no category. When one account is off budget, the on-budget side can take one with recategorize_transaction.',
    {
      from_account: z.string().describe('Source account name or ID'),
      to_account: z.string().describe('Destination account name or ID'),
      amount: z
        .number()
        .describe('Transfer amount (positive number, e.g., 5000.00)'),
      date: z
        .string()
        .optional()
        .describe('Date (YYYY-MM-DD or natural language). Defaults to today.'),
      notes: z.string().optional().describe('Transfer notes'),
      cleared: z
        .boolean()
        .optional()
        .describe('Whether both sides of the transfer are marked cleared. Defaults to true.'),
      allow_duplicate: z
        .boolean()
        .optional()
        .describe(
          'Create it even though a transfer between the same two accounts, on the same ' +
            'date, for the same amount already exists. Two identical transfers in one day ' +
            'are ordinary: a cash withdrawal split across two operations, or a card paid ' +
            'twice.',
        ),
    },
    { title: 'Transfer between accounts', readOnlyHint: false },
    async ({ from_account, to_account, amount, date, notes, cleared, allow_duplicate }) =>
      // Serialised with every other transaction write, so two calls
      // sent without awaiting the first cannot read each other half
      // done (#111).
      queueTransactionWrite(async () => {
      try {
        await ensureConnection();

        const fromId = await resolveAccountId(from_account);
        const toId = await resolveAccountId(to_account);
        if (fromId === toId) {
          throw new Error('Cannot transfer to the same account. Nothing was created.');
        }
        const txnDate = resolveDate(date);
        // A negative amount used to be recorded in the direction the accounts
        // gave, which is the opposite of what whoever writes one means.
        const amountCents = Number.isFinite(amount) ? amountToCents(amount) : 0;
        if (amountCents <= 0) {
          throw new Error(
            `Amount must be a positive number. Got ${amount}. To move money the other way, swap ` +
              'from_account and to_account. Nothing was created.',
          );
        }

        // Find the transfer payee for the destination account
        const payees = await api.getPayees();
        const transferPayee = payees.find((p) => p.transfer_acct === toId);

        if (!transferPayee) {
          throw new Error(
            `Could not find transfer payee for destination account. This may indicate the account is not set up for transfers.`,
          );
        }

        // The same check every other write uses, on the row this is about to
        // write: the source account, this date, this amount (#98).
        //
        // The row this writes is the one to compare, whichever way the caller
        // phrased it. What also writes the same two rows is the payee
        // shortcut in `create_transaction`, where the sign chooses the
        // direction, and a transfer made that way is found here.
        //
        // Narrowed to the same pair of accounts. Without that, a withdrawal of
        // the same amount to a different account on the same day would be
        // reported as a duplicate of this one, and in a real budget money
        // moves through several accounts in a day on its way to cash.
        //
        // By payee id, not by name. A transfer payee is named after its
        // account and Actual allows two accounts to share a name, so comparing
        // names called a transfer to one "Ahorro" a repeat of a transfer to
        // the other. The id is also what survives a rename: the payee follows
        // its account either way, so nothing is lost by not reading the name.
        if (!allow_duplicate) {
          // The other account first, which nothing here looked at (#161).
          // Measured: with the payment already imported into the destination
          // as an ordinary row, this wrote its own leg on top and the account
          // showed the money arriving twice, on the same day and a day apart
          // alike. The batch learned to check this; the single transfer did
          // not, so the same import still duplicated through this door.
          const counterpart = await findUnlinkedCounterpart(toId, txnDate, -amountCents);
          if (counterpart.length > 0) {
            const toName =
              (await api.getAccounts()).find((a) => a.id === toId)?.name ?? to_account;
            return {
              content: [
                {
                  type: 'text' as const,
                  text: describeCounterpartClash(counterpart, toName, txnDate).join('\n'),
                },
              ],
            };
          }

          // And the account the money leaves, where the bank can have brought
          // the payment in as an ordinary row.
          const unlinked = await findUnlinkedCounterpart(fromId, txnDate, amountCents, {
            alreadyPulled: true,
          });
          if (unlinked.length > 0) {
            const fromName =
              (await api.getAccounts()).find((a) => a.id === fromId)?.name ?? from_account;
            return {
              content: [
                {
                  type: 'text' as const,
                  text: describeSourceClash(unlinked, fromName, transferPayee.id).join('\n'),
                },
              ],
            };
          }

          const existing = await findPossibleDuplicates(fromId, txnDate, -amountCents, {
            alreadyPulled: true,
          });
          const sameTransfer = existing.filter(
            (t) => t.isTransfer && t.payeeId === transferPayee.id,
          );
          if (sameTransfer.length > 0) {
            const fromName =
              (await api.getAccounts()).find((a) => a.id === fromId)?.name ?? from_account;
            return {
              content: [
                {
                  type: 'text' as const,
                  text: describePossibleDuplicates(sameTransfer, fromName, [
                    'Same two accounts, same date, same amount. If this is a second, genuine',
                    'movement rather than the same one recorded twice, call again with',
                    'allow_duplicate: true. Two identical transfers in a day are ordinary:',
                    'a withdrawal split across two operations, or a card paid twice.',
                  ]).join('\n'),
                },
              ],
            };
          }
        }

        const transaction: Record<string, unknown> = {
          date: txnDate,
          amount: -amountCents, // negative from source
          payee: transferPayee.id,
          // Said rather than left out. Without it the engine marks this row
          // cleared and the matching one not, which is what #304 reported.
          cleared: cleared ?? true,
        };

        if (notes) {
          transaction.notes = notes;
        }

        // Given its id before sending, so a failure afterwards can be answered
        // by identity rather than guessed at (#79, #93). A repeated transfer
        // moves the money twice and leaves two pairs of linked rows to unpick.
        const marker = newWriteMarker();
        transaction.id = marker;

        // Get account names for confirmation
        const accounts = await api.getAccounts();
        const fromAcct = accounts.find((a) => a.id === fromId);
        const toAcct = accounts.find((a) => a.id === toId);

        // The rows that moved money: the one written, or its parts when a rule
        // split it.
        let moved: SavedRow[] = [];
        let added = false;

        try {
          await api.addTransactions(fromId, [transaction as any], {
            runTransfers: true,
          });
          added = true;
          const saved = await findSavedRow(marker);
          if (saved?.isParent) moved = (await findSavedParts([saved.id])) ?? [];
          else if (saved) moved = [saved];
          if (cleared ?? true) await clearMatchingRows(moved);
          await syncNow();
        } catch (error) {
          if (!needsChecking(error, added)) throw error;
          const { verdict, message } = await verifyFailedWrite(error, {
            action: 'The transfer',
            whereToLook: `${fromAcct?.name || fromId} on ${txnDate}`,
            probe: {
            marker,
            find: findByMarker,
            corroborate: () => corroborateAbsence(fromId, marker),
          },
          });
          throw new WriteReportedError(message, verdict);
        }

        const states = await readTransferCleared(moved);
        const clearedText = describeCleared({
          written: moved,
          states,
          accounts,
          here: fromAcct?.name || fromId,
        });

        return {
          content: [
            {
              type: 'text',
              text: [
                'Transfer created:',
                `  From:   ${fromAcct?.name || fromId}`,
                `  To:     ${toAcct?.name || toId}`,
                `  Amount: ${formatMoney(amountCents)}`,
                `  Date:   ${txnDate}`,
                `  Cleared: ${clearedText}`,
                notes ? `  Notes:  ${notes}` : '',
              ]
                .filter(Boolean)
                .join('\n'),
            },
          ],
        };
      } catch (error) {
        // A write that landed is not an error the caller should act on by
        // retrying, whatever the operation did afterwards. A duplicate landed
        // twice, so that applies to it most of all.
        if (error instanceof WriteReportedError && (error.verdict === 'applied' || error.verdict === 'duplicated')) {
          return { content: [{ type: 'text', text: error.message }] };
        }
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
