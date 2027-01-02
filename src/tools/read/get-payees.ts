import type { Registrar } from '../../utils/registrar.js';
import { ensureConnection } from '../../connection.js';
import { sectionHeader } from '../../utils/formatters.js';
import { listPayees } from '../../utils/account-payee.js';
import { describeError } from '../../utils/errors.js';

export function registerGetPayees(server: Registrar): void {
  server.tool(
    'get_payees',
    'List all payees in the budget. Useful for seeing available payees and their IDs.',
    {},
    { title: 'List payees', readOnlyHint: true },
    async () => {
      try {
        await ensureConnection();
        const { ordinary, accounts } = await listPayees();
        const lines = [sectionHeader(`Payees (${ordinary.length})`), '', ...ordinary, ...accounts];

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
