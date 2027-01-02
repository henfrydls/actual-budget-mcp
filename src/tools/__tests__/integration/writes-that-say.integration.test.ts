import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});
vi.mock('../../../connection.js', async () => {
  const real = await vi.importActual<typeof import('@actual-app/api')>('@actual-app/api');
  return {
    ensureConnection: vi.fn().mockResolvedValue(undefined),
    getInternal: () => (real as unknown as { internal: unknown }).internal,
  };
});

import { initTestEngine, shutdownTestEngine, createFreshBudget, api } from './actual-engine.js';
import { createTransaction } from '../../write/create-transaction.js';
import { createTransactions } from '../../write/create-transactions.js';
import { createSplitTransaction } from '../../write/create-split-transaction.js';
import { registerCreateTransfer } from '../../write/create-transfer.js';
import { registerTransferBetweenCategories } from '../../write/transfer-between-categories.js';
import { registerUpdateBudgetAmount } from '../../write/update-budget-amount.js';
import { updateTransactionFields } from '../../write/update-transaction.js';
import { resolveMonth } from '../../../utils/dates.js';
import * as transactions from '../../../utils/transactions.js';
import * as clock from '../../../utils/sync-clock.js';
import { testInternal } from './actual-engine.js';

type Reply = { content: Array<{ text: string }>; isError?: boolean };
type Handler = (args: Record<string, unknown>) => Promise<Reply>;
function toolOf(register: (server: never) => void): { handler: Handler; hints: Record<string, unknown> } {
  let call: unknown[] = [];
  register({ tool: (...a: unknown[]) => (call = a) } as never);
  return { handler: call.at(-1) as Handler, hints: call.at(-2) as Record<string, unknown> };
}

describe.skipIf(process.env.SKIP_ACTUAL_INTEGRATION === '1')('writes that say what happened', () => {
  let checking = '';
  let savings = '';
  let food = '';
  let fun = '';
  let salary = '';

  const fresh = (name: string) =>
    createFreshBudget(async () => {
      checking = await api.createAccount({ name: 'Checking', type: 'checking' } as never, 0);
      savings = await api.createAccount({ name: 'Savings', type: 'savings' } as never, 0);
      const group = await api.createCategoryGroup({ name: 'Living' } as never);
      food = await api.createCategory({ name: 'Food', group_id: group } as never);
      fun = await api.createCategory({ name: 'Fun', group_id: group } as never);
      const income = (await api.getCategoryGroups()).find((g) => g.is_income)!;
      salary = await api.createCategory({
        name: 'Salary',
        group_id: income.id,
        is_income: true,
      } as never);
    }, name);
  const rows = async (account: string) =>
    await api.getTransactions(account, '1900-01-01', '9999-12-31');
  /** A payee whose learned category is not the one asked for, so it is corrected. */
  const ruleTo = (category: string) =>
    api.createRule({
      stage: null,
      conditionsOp: 'and',
      conditions: [{ field: 'notes', op: 'is', value: 'n' }],
      actions: [{ op: 'set', field: 'category', value: category }],
    } as never);

  beforeAll(initTestEngine, 60_000);
  afterAll(shutdownTestEngine);
  afterEach(() => vi.restoreAllMocks());

  const transfer = (args: Record<string, unknown>) =>
    toolOf(registerCreateTransfer as never).handler({
      from_account: 'Checking',
      to_account: 'Savings',
      amount: 500,
      date: '2026-06-10',
      ...args,
    });
  const budget = (args: Record<string, unknown>) =>
    toolOf(registerUpdateBudgetAmount as never).handler(args);

  describe('a failure after the transaction was added', () => {
    it('create_transaction says it was saved', async () => {
      await fresh('late-single');
      await ruleTo(fun);
      vi.spyOn(transactions, 'updatePreservingChildAmount').mockRejectedValue(new Error('odd'));
      const call = createTransaction({
        account: 'Checking',
        amount: -5,
        category: 'Food',
        notes: 'n',
        date: '2026-06-01',
      } as never);
      await expect(call).rejects.toMatchObject({ verdict: 'applied' });
      await expect(call).rejects.toThrow(/was saved.*Do not repeat it.*odd/s);
      expect(await rows(checking)).toHaveLength(1);
    });

    it('a split and a transfer say it too', async () => {
      await fresh('late-others');
      vi.spyOn(clock, 'syncNow').mockImplementation(async (options) => {
        if (options?.pulling) return { ok: true };
        throw new Error('odd');
      });
      await expect(
        createSplitTransaction({
          account: 'Checking',
          amount: -7,
          date: '2026-06-01',
          splits: [
            { category: 'Food', amount: -4 },
            { category: 'Fun', amount: -3 },
          ],
        }),
      ).rejects.toMatchObject({ verdict: 'applied' });
      const reply = await transfer({});
      expect(reply.isError).toBeFalsy();
      expect(reply.content[0].text).toMatch(/The transfer was saved.*Do not repeat it/s);
    });

    it('a batch names the row it could not correct, and is not an error', async () => {
      await fresh('late-batch');
      await ruleTo(fun);
      vi.spyOn(transactions, 'updatePreservingChildAmount').mockRejectedValue(new Error('odd'));
      const text = (
        await createTransactions({
          transactions: [
            { account: 'Checking', amount: -1, date: '2026-06-01' },
            { account: 'Checking', amount: -5, category: 'Food', notes: 'n', date: '2026-06-01' },
          ],
        })
      ).join('\n');
      expect(text).toMatch(/Created 2 transactions.*could not be put back.*row 2 .*odd/s);
      expect(text).not.toMatch(/row 1 \(/);
    });

    it('a refusal from Actual is still only an error', async () => {
      await fresh('refused');
      vi.spyOn(api, 'addTransactions').mockRejectedValue(new Error('refused outright'));
      const call = createTransaction({ account: 'Checking', amount: -5, date: '2026-06-01' } as never);
      await expect(call).rejects.toThrow(/^refused outright$/);
    });
  });

  describe('create_transfer', () => {
    it.each(['2026-06-10', '2026-06-09', '2026-06-11'])(
      'does not repeat a payment already imported into the source account on %s',
      async (date) => {
        await fresh('source');
        await api.importTransactions(checking, [
          { date, amount: -50000, payee_name: 'BANK TRF', imported_id: 'x1' },
        ] as never);
        const text = (await transfer({})).content[0].text;
        expect(text).toMatch(/nothing was created.*BANK TRF/is);
        expect(await rows(checking)).toHaveLength(1);
        expect(await rows(savings)).toHaveLength(0);

        // The way out it names has to work.
        const row = (await rows(checking))[0];
        const payee = /payee: "([^"]+)"/.exec(text)![1];
        expect(text).toContain(row.id);
        await updateTransactionFields({ transaction_id: row.id, payee } as never);
        expect((await rows(savings)).map((t) => t.amount)).toEqual([50000]);
      },
    );

    it('goes ahead when told to, or when the row is not that payment', async () => {
      await fresh('source-other');
      await api.importTransactions(checking, [
        { date: '2026-06-10', amount: 50000, payee_name: 'Refund' },
        { date: '2026-06-08', amount: -50000, payee_name: 'Two days before' },
      ] as never);
      expect((await transfer({})).content[0].text).toContain('Transfer created:');
      await fresh('source-allowed');
      await api.importTransactions(checking, [
        { date: '2026-06-10', amount: -50000, payee_name: 'BANK TRF' },
      ] as never);
      const text = (await transfer({ allow_duplicate: true })).content[0].text;
      expect(text).toContain('Transfer created:');
      expect(await rows(checking)).toHaveLength(2);
    });

    it.each([-100, 0, 0.001])('refuses %s', async (amount) => {
      await fresh('amount');
      const reply = await transfer({ amount });
      expect(reply.isError).toBe(true);
      expect(reply.content[0].text).toMatch(/must be a positive number.*Nothing was created/s);
      expect(await rows(checking)).toHaveLength(0);
    });
  });

  describe('update_budget_amount', () => {
    const month = resolveMonth();

    it.each(['absolute', 'delta'])('refuses an income category, mode %s', async (mode) => {
      await fresh('income');
      const reply = await budget({ category: salary, amount: 50, month, mode });
      expect(reply.isError).toBe(true);
      expect(reply.content[0].text).toMatch(/Salary.*no budgeted figure.*nothing was changed/s);
    });

    it('takes one in a tracking budget, which has a figure for it', async () => {
      await fresh('tracking');
      await testInternal().send('preferences/save', { id: 'budgetType', value: 'tracking' });
      await testInternal().send('reset-budget-cache');
      const reply = await budget({ category: salary, amount: 50, month });
      expect(reply.content[0].text).toMatch(/Old: 0\.00\n {2}New: 50\.00/);
    });

    it('says so when the budget does not show what was sent', async () => {
      await fresh('not-kept');
      vi.spyOn(api, 'setBudgetAmount').mockResolvedValue(undefined as never);
      const reply = await budget({ category: food, amount: 50, month });
      expect(reply.isError).toBe(true);
      expect(reply.content[0].text).toMatch(/50\.00 was sent for Food.*shows 0\.00/s);
    });

    it('says the figure was sent when it cannot be read back', async () => {
      await fresh('read-back');
      const read = api.getBudgetMonth;
      const failing = () => {
        let reads = 0;
        vi.spyOn(api, 'getBudgetMonth').mockImplementation(async (m) => {
          if (++reads > 1) throw new Error('database is locked');
          return await read(m);
        });
      };
      failing();
      const reply = await budget({ category: food, amount: 50, month, mode: 'delta' });
      expect(reply.isError).toBe(true);
      expect(reply.content[0].text).toMatch(
        /Food in .*: 0\.00 -> 50\.00\. That was sent.*database is locked.*Do not repeat it/s,
      );
      vi.restoreAllMocks();
      failing();
      const moved = await toolOf(registerTransferBetweenCategories as never).handler({
        from: 'Food',
        to: 'Fun',
        amount: 20,
        month,
      });
      expect(moved.isError).toBe(true);
      expect(moved.content[0].text).toMatch(
        /20\.00 from Food to Fun\. That was sent.*Do not repeat it/s,
      );
      vi.restoreAllMocks();
      const after = JSON.stringify(await api.getBudgetMonth(month));
      expect(after).toContain('"budgeted":3000');
      expect(after).toContain('"budgeted":2000');
    });

    it('does not say that a repeated call is safe', () => {
      expect(toolOf(registerUpdateBudgetAmount as never).hints).toMatchObject({
        idempotentHint: false,
      });
    });
  });

  describe('create_split_transaction', () => {
    const split = (payee?: string) =>
      createSplitTransaction({
        account: 'Checking',
        amount: -7,
        date: '2026-06-01',
        payee,
        notes: 'n',
        splits: [
          { category: 'Food', amount: -4 },
          { category: food === '' ? '' : 'Fun', amount: -3 },
        ],
      });

    it.each(['Savings', ' savings ', 'Checking'])('refuses the account "%s" as payee', async (name) => {
      await fresh('split-account');
      await expect(split(name)).rejects.toThrow(/one of your accounts.*Nothing was created/s);
      expect(await rows(checking)).toHaveLength(0);
      const ordinary = (await api.getPayees()).filter((p) => !p.transfer_acct && p.name !== '');
      expect(ordinary.filter((p) => /savings|checking/i.test(p.name))).toEqual([]);
    });

    it('takes an ordinary payee that shares its name with an account', async () => {
      await fresh('split-both');
      await api.createPayee({ name: 'Savings' });
      expect((await split('Savings')).join('\n')).toContain('Payee:    Savings');
    });

    it('reports what a rule changed', async () => {
      await fresh('split-rule');
      await api.createRule({
        stage: null,
        conditionsOp: 'and',
        conditions: [{ field: 'notes', op: 'is', value: 'n' }],
        actions: [{ op: 'set', field: 'notes', value: 'changed' }],
      } as never);
      const text = (await split('Shop')).join('\n');
      expect(text).toContain('Notes:    changed (set by one of your rules, asked for n)');
      expect(text).toMatch(/Payee: {4}Shop\n/);
      expect(text).toMatch(/- Food: -4\.00.*\n.*- Fun: -3\.00/);
    });
  });
});
