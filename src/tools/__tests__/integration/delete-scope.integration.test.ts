import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});
vi.mock('../../../connection.js', () => ({
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import { initTestEngine, shutdownTestEngine, createFreshBudget, api } from './actual-engine.js';
import { deleteCategoryGuarded, registerDeleteCategory } from '../../write/delete-category.js';
import {
  deleteCategoryGroupGuarded,
  registerDeleteCategoryGroup,
} from '../../write/delete-category-group.js';
import { deletePayeeGuarded } from '../../write/delete-payee.js';
import { deleteTransactionGuarded } from '../../write/delete-transaction.js';
import { registerUpdateBudgetAmount } from '../../write/update-budget-amount.js';
import { resolveMonth } from '../../../utils/dates.js';
import { transactionsQuery } from '../../../utils/transaction-query.js';

const MONTH = resolveMonth();
type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
function handlerOf(register: (server: never) => void): Handler {
  let handler: Handler | undefined;
  register({ tool: (...a: unknown[]) => (handler = a.at(-1) as Handler) } as never);
  return handler!;
}

type Row = Record<string, unknown> & { id: string };
async function rows(filter: Record<string, unknown> = {}): Promise<Row[]> {
  const result = await api.runQuery(
    transactionsQuery('all')
      .filter(filter)
      .select(['id', 'account', 'amount', 'category', 'payee', 'is_child', 'is_parent', 'transfer_id']),
  );
  return (result as { data: Row[] }).data;
}

describe.skipIf(process.env.SKIP_ACTUAL_INTEGRATION === '1')('what a delete takes with it', () => {
  let checking = '';
  let savings = '';
  let fun = '';
  let hobbies = '';
  let food = '';

  const fresh = (name: string) =>
    createFreshBudget(async () => {
      checking = await api.createAccount({ name: 'Checking', type: 'checking' } as never, 0);
      savings = await api.createAccount({ name: 'Savings', type: 'savings' } as never, 0);
      const leisure = await api.createCategoryGroup({ name: 'Leisure' } as never);
      const living = await api.createCategoryGroup({ name: 'Living' } as never);
      fun = await api.createCategory({ name: 'Fun', group_id: leisure } as never);
      hobbies = await api.createCategory({ name: 'Hobbies', group_id: leisure } as never);
      food = await api.createCategory({ name: 'Food', group_id: living } as never);
    }, name);

  const add = (account: string, list: unknown[], runTransfers = false) =>
    api.addTransactions(account, list as never, { learnCategories: false, runTransfers });
  const split = (payee: string) => ({
    date: '2026-06-05',
    amount: -7000,
    payee_name: payee,
    subtransactions: [
      { amount: -4000, category: fun },
      { amount: -3000, category: food },
    ],
  });
  const payeeOf = async (account: string) =>
    (await api.getPayees()).find((p) => p.transfer_acct === account)!.id;

  beforeAll(initTestEngine, 60_000);
  afterAll(shutdownTestEngine);

  it('refuses to move the transactions of a category to itself', async () => {
    await fresh('to-itself');
    await add(checking, [{ date: '2026-06-01', amount: -500, category: fun }]);
    const call = deleteCategoryGuarded({
      category: 'Fun',
      transfer_to: fun,
      confirm: true,
      confirm_name: 'Fun',
    });
    await expect(call).rejects.toThrow(/itself.*Nothing was deleted/s);
    expect((await rows())[0].category).toBe(fun);
  });

  it('refuses a category of the other kind in the preview, which Actual would refuse later', async () => {
    await fresh('other-kind');
    const income = (await api.getCategoryGroups()).find((g) => g.is_income)!;
    await api.createCategory({ name: 'Salary', group_id: income.id, is_income: true } as never);
    for (const [category, transfer_to] of [['Fun', 'Salary'], ['Salary', 'Fun']]) {
      await expect(deleteCategoryGuarded({ category, transfer_to })).rejects.toThrow(
        /for (income|spending) and .* is for (income|spending).*Nothing was deleted/s,
      );
    }
  });

  it('names the scheduled payments that a payee would leave without one', async () => {
    await fresh('scheduled-payee');
    const payee = await api.createPayee({ name: 'Landlord' } as never);
    await api.createSchedule({
      name: 'Rent',
      payee,
      account: checking,
      amount: -50000,
      amountOp: 'is',
      date: '2099-02-01',
    } as never);
    const { lines } = await deletePayeeGuarded({ payee: 'Landlord' });
    expect(lines.join('\n')).toMatch(/Scheduled payments that lose it too: 1\n +- Rent\n.*merge_into/);
    await deletePayeeGuarded({ payee: 'Landlord', confirm: true, confirm_name: 'Landlord' });
    expect((await api.getSchedules()) as unknown[]).toEqual([
      expect.objectContaining({ name: 'Rent', payee: null }),
    ]);
  });

  it('refuses to move the transactions of a group into that group', async () => {
    await fresh('into-the-group');
    await add(checking, [{ date: '2026-06-01', amount: -500, category: fun }]);
    const call = deleteCategoryGroupGuarded({
      group: 'Leisure',
      transfer_to: 'Hobbies',
      confirm: true,
      confirm_name: 'Leisure',
    });
    await expect(call).rejects.toThrow(/Hobbies.*in "Leisure".*Nothing was deleted/s);
    expect((await api.getCategories()).some((c) => c.id === hobbies)).toBe(true);
    expect((await rows())[0].category).toBe(fun);
  });

  it('counts the parts of splits in the preview of a category', async () => {
    await fresh('parts');
    await add(checking, [split('A'), split('B'), { date: '2026-06-01', amount: -500, category: fun }]);
    const text = (await deleteCategoryGuarded({ category: 'Fun' })).lines.join('\n');
    expect(text).toContain('Transactions: 3, 2 of them parts of splits (left uncategorised)');
    const other = (await deleteCategoryGuarded({ category: 'Hobbies' })).lines.join('\n');
    expect(other).toContain('Transactions: 0 (left uncategorised)');
  });

  it('counts a payee that is only on a part, and a split once', async () => {
    await fresh('payee-parts');
    const shop = await api.createPayee({ name: 'Shop' });
    await add(checking, [
      {
        ...split('Market'),
        subtransactions: [
          { amount: -4000, category: fun, payee: shop },
          { amount: -3000, category: food, payee: shop },
        ],
      },
    ]);
    const text = (await deletePayeeGuarded({ payee: 'Shop' })).lines.join('\n');
    expect(text).toContain('Transactions referencing it: 1 ');
  });

  it('says that the other side of a transfer goes too, before and after', async () => {
    await fresh('transfer');
    await add(checking, [{ date: '2026-06-01', amount: -50000, payee: await payeeOf(savings) }], true);
    const own = (await rows({ account: checking }))[0];
    const other = (await rows({ account: savings }))[0];

    const preview = await deleteTransactionGuarded({ transaction_id: own.id });
    expect(preview.lines.join('\n')).toMatch(/transfer.*also deleted:.* 500\.00 {2}Savings/s);
    expect(preview.lines.join('\n')).toContain(other.id);

    const done = await deleteTransactionGuarded({ transaction_id: own.id, confirm: true });
    expect(await rows({ account: savings })).toEqual([]);
    expect(done.lines.join('\n')).toMatch(/also deleted:.* 500\.00 {2}Savings/s);
  });

  it('says it for a split with a transfer among its parts', async () => {
    await fresh('split-transfer');
    await add(
      checking,
      [
        {
          date: '2026-06-05',
          amount: -7000,
          subtransactions: [
            { amount: -4000, category: fun },
            { amount: -3000, payee: await payeeOf(savings) },
          ],
        },
      ],
      true,
    );
    const parent = (await rows({ account: checking, is_parent: true }))[0];
    expect(await rows({ account: savings })).toHaveLength(1);
    const preview = await deleteTransactionGuarded({ transaction_id: parent.id });
    const text = preview.lines.join('\n');
    await deleteTransactionGuarded({ transaction_id: parent.id, confirm: true });
    const left = await rows({ account: savings });
    // Whatever the engine does with that row is what the preview has to say.
    expect({ left: left.length, said: /also deleted:.* 30\.00 {2}Savings/s.test(text) }).toEqual({
      left: 0,
      said: true,
    });
  });

  it('says that the part of a split on the other side stays, without its payee', async () => {
    await fresh('other-side-part');
    await add(
      checking,
      [
        {
          date: '2026-06-05',
          amount: -7000,
          subtransactions: [
            { amount: -4000, category: fun },
            { amount: -3000, payee: await payeeOf(savings) },
          ],
        },
      ],
      true,
    );
    const far = (await rows({ account: savings }))[0];
    const text = (await deleteTransactionGuarded({ transaction_id: far.id })).lines.join('\n');
    expect(text).toMatch(/part of a split\. That part stays.*Checking/s);
    expect(text).not.toMatch(/also deleted/);
    await deleteTransactionGuarded({ transaction_id: far.id, confirm: true });
    const part = (await rows({ account: checking, amount: -3000 }))[0];
    expect(part).toMatchObject({ transfer_id: null, payee: null });
  });

  it.each(['category', 'group'])('waits for a budget change while deleting a %s', async (what) => {
    await fresh(`queue-${what}`);
    await api.setBudgetAmount(MONTH, fun, 10000);
    await api.setBudgetAmount(MONTH, food, 20000);
    // Held half way: it has read the figure and has not written the new one.
    const write = api.setBudgetAmount;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached = () => {};
    const halfway = new Promise<void>((resolve) => (reached = resolve));
    const spy = vi.spyOn(api, 'setBudgetAmount').mockImplementationOnce(async (...args) => {
      reached();
      await held;
      return await write(...args);
    });
    const deletes = vi.spyOn(api, what === 'category' ? 'deleteCategory' : 'deleteCategoryGroup');
    try {
      const change = handlerOf(registerUpdateBudgetAmount as never)({
        category: food,
        amount: 10,
        month: MONTH,
        mode: 'delta',
      });
      await halfway;
      const remove =
        what === 'category'
          ? handlerOf(registerDeleteCategory as never)({
              category: 'Fun',
              transfer_to: 'Food',
              confirm: true,
              confirm_name: 'Fun',
            })
          : handlerOf(registerDeleteCategoryGroup as never)({
              group: 'Leisure',
              transfer_to: 'Food',
              confirm: true,
              confirm_name: 'Leisure',
            });
      await new Promise((resolve) => setTimeout(resolve, 150));
      const early = deletes.mock.calls.length;
      release();
      await Promise.all([change, remove]);
      expect(early).toBe(0);
      expect(deletes).toHaveBeenCalledTimes(1);
    } finally {
      release();
      spy.mockRestore();
      deletes.mockRestore();
    }
    const month = (await api.getBudgetMonth(MONTH)) as never as {
      categoryGroups: Array<{ categories: Array<{ id: string; budgeted: number }> }>;
    };
    const kept = month.categoryGroups.flatMap((g) => g.categories).find((c) => c.id === food);
    expect(kept?.budgeted).toBe(20000 + 10000 + 1000);
  });
});
