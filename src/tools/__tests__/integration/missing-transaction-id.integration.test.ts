import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('../../../connection.js', () => ({
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import { McpServer } from '@modelcontextprotocol/server';
import { sdkRegistrar } from '../../../utils/registrar.js';
import { initTestEngine, shutdownTestEngine, createFreshBudget, api } from './actual-engine.js';
import { updateTransactionFields } from '../../write/update-transaction.js';
import { registerRecategorizeTransaction } from '../../write/recategorize-transaction.js';
import { transactionsQuery } from '../../../utils/transaction-query.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';

/** Shaped like an id from get_transactions, and matching nothing. */
const NOWHERE = '00000000-0000-4000-8000-000000000296';
const NOT_FOUND = /No transaction with id 00000000-0000-4000-8000-000000000296 exists in this budget/;

type Reply = { content: Array<{ text: string }>; isError?: boolean };

function recategorize(): (input: { transaction_id: string; category: string }) => Promise<Reply> {
  let handler: ((input: never) => Promise<Reply>) | undefined;
  const server = {
    tool: (...args: unknown[]) => {
      handler = args[args.length - 1] as typeof handler;
    },
  } as unknown as McpServer;
  registerRecategorizeTransaction(sdkRegistrar(server));
  return handler as never;
}

/**
 * #296. `updateTransaction` on an id that matches no row changes nothing and
 * does not throw, so both tools that reach it used to answer "updated".
 *
 * The rows below are the ones an existence check could wrongly call missing,
 * which is the opposite failure: a split parent, which the `inline` view the
 * guard used to read cannot see; one part of a split; a row on a closed
 * account; and one dated after today.
 */
describe.skipIf(skip)('writes by transaction id refuse an id that matches nothing (#296)', () => {
  const ids: Record<string, string> = {};
  let groceries = '';

  beforeAll(async () => {
    await initTestEngine();
    await createFreshBudget(async () => {
      const open = await api.createAccount({ name: 'Open', type: 'checking' } as never, 0);
      const closed = await api.createAccount({ name: 'Old Card', type: 'credit' } as never, 0);
      const group = await api.createCategoryGroup({ name: 'G' } as never);
      groceries = await api.createCategory({ name: 'Groceries', group_id: group } as never);
      const other = await api.createCategory({ name: 'Other', group_id: group } as never);
      await api.addTransactions(
        open,
        [
          { date: '2026-06-06', amount: -500, payee_name: 'ORDINARY' },
          { date: '2999-01-01', amount: -1000, payee_name: 'AHEAD' },
          {
            date: '2026-06-05',
            amount: -7000,
            payee_name: 'THE-SPLIT',
            subtransactions: [
              { amount: -4000, category: other },
              { amount: -3000, category: other },
            ],
          },
        ] as never,
        { learnCategories: false, runTransfers: false },
      );
      await api.addTransactions(
        closed,
        [
          { date: '2026-06-07', amount: -900, payee_name: 'ON-THE-CARD' },
          { date: '2026-06-07', amount: 900, payee_name: 'OFFSET' },
        ] as never,
        { learnCategories: false, runTransfers: false },
      );
    });
    // Closed outside the fixture: closing inside it does not stick.
    const accounts = await api.getAccounts();
    await api.closeAccount(accounts.find((a) => a.name === 'Old Card')!.id);

    const rows = (
      (await api.runQuery(
        transactionsQuery('all').select(['id', 'amount', 'is_child']),
      )) as { data: Array<{ id: string; amount: number; is_child: boolean }> }
    ).data;
    const by = (amount: number, child = false) =>
      rows.find((r) => r.amount === amount && Boolean(r.is_child) === child)!.id;
    ids.ordinary = by(-500);
    ids.ahead = by(-1000);
    ids.parent = by(-7000);
    ids.child = by(-4000, true);
    ids.closed = by(-900);
  }, 120_000);

  afterAll(async () => {
    await shutdownTestEngine();
  });

  it('update_transaction says the id matches nothing, instead of "updated"', async () => {
    await expect(updateTransactionFields({ transaction_id: NOWHERE, notes: 'x' })).rejects.toThrow(
      NOT_FOUND,
    );
  });

  it('refuses with an amount given too, where the split guard never looked the row up', async () => {
    await expect(updateTransactionFields({ transaction_id: NOWHERE, amount: -12 })).rejects.toThrow(
      NOT_FOUND,
    );
  });

  it('creates no payee on the way to refusing', async () => {
    const before = (await api.getPayees()).length;

    await expect(
      updateTransactionFields({ transaction_id: NOWHERE, payee: 'A payee nobody has' }),
    ).rejects.toThrow(NOT_FOUND);

    const payees = await api.getPayees();
    expect(payees.length).toBe(before);
    expect(payees.some((p) => p.name === 'A payee nobody has')).toBe(false);
  });

  it('recategorize_transaction says the id matches nothing', async () => {
    const reply = await recategorize()({ transaction_id: NOWHERE, category: 'Groceries' });

    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toMatch(NOT_FOUND);
    expect(reply.content[0].text).not.toContain('recategorized');
  });

  for (const kind of ['ordinary', 'ahead', 'parent', 'child', 'closed'] as const) {
    it(`still updates a row that exists: ${kind}`, async () => {
      const note = `seen-${kind}`;
      await updateTransactionFields({ transaction_id: ids[kind], notes: note });
      // Let the write land before reading it back (see unsettled-reads.ts).
      await new Promise((resolve) => setTimeout(resolve, 0));

      const rows = (
        (await api.runQuery(
          transactionsQuery('all').filter({ id: ids[kind] }).select(['notes', 'amount']),
        )) as { data: Array<{ notes: string; amount: number }> }
      ).data;
      expect(rows[0]?.notes).toBe(note);
    });
  }

  it('still recategorizes a split part and keeps its amount', async () => {
    const reply = await recategorize()({ transaction_id: ids.child, category: 'Groceries' });
    expect(reply.isError, reply.content[0].text).toBeFalsy();
    // Let the write land before reading it back (see unsettled-reads.ts).
    await new Promise((resolve) => setTimeout(resolve, 0));

    const rows = (
      (await api.runQuery(
        transactionsQuery('all').filter({ id: ids.child }).select(['category', 'amount']),
      )) as { data: Array<{ category: string; amount: number }> }
    ).data;
    expect(rows[0]).toMatchObject({ category: groceries, amount: -4000 });
  });
});
