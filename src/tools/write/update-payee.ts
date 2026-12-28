import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { resolvePayeeId } from '../../utils/resolvers.js';
import { describeError } from '../../utils/errors.js';
import { syncNow } from '../../utils/sync-clock.js';
import { requireName } from '../../utils/names.js';

export function registerUpdatePayee(server: Registrar): void {
  server.tool(
    'update_payee',
    'Rename a payee, which also shows on the transactions it already has. This does not merge (delete_payee does): with a name another payee has, ' +
      'both remain. The payee that stands for one of your accounts takes its name from the account: use update_account.',
    {
      payee: z.string().describe('Payee name or ID'),
      name: z.string().describe('New name for the payee'),
    },
    { title: 'Rename payee', readOnlyHint: false, idempotentHint: true },
    async ({ payee, name }) => {
      try {
        await ensureConnection();
        const wanted = requireName(name, 'payee', 'Nothing was changed.');
        const payeeId = await resolvePayeeId(payee);

        const payees = await api.getPayees();
        const p = payees.find((x) => x.id === payeeId);
        const oldName = p?.name || payee;
        // Actual shows the account's name for this payee and ignores one of
        // its own, so the rename went through and changed nothing (#337).
        if (p?.transfer_acct) {
          throw new Error(
            `"${oldName}" is the payee that stands for your account of that name, and takes its ` +
              'name from it, so nothing was changed. To rename the account, use update_account.',
          );
        }

        await api.updatePayee(payeeId, { name: wanted } as any);
        await syncNow();

        return {
          content: [{
            type: 'text',
            text: `Payee renamed: ${oldName} → ${wanted}`,
          }],
        };
      } catch (error) {
        const message = describeError(error);
        return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
      }
    },
  );
}
