import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('../../../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../connection.js')>()),
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import { api, createFreshBudget, initTestEngine, shutdownTestEngine } from './actual-engine.js';
import { registerAllTools } from '../../index.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';
const DATE = '2026-12-01';

type Row = {
  id: string;
  category: string | null;
  notes: string | null;
  transfer_id: string | null;
  subtransactions?: Row[];
};

/** Changes that were reported as done and were not (#336, #337, #338). */
describe.skipIf(skip)('a change Actual does not make', () => {
  const tools = new Map<
    string,
    (args: unknown, extra: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>
  >();
  let checking = '';
  let savings = '';
  let loan = '';
  let house = '';
  let old = '';
  let food = '';

  const call = async (name: string, args: unknown) => {
    const reply = await tools.get(name)!(args, {});
    return { text: reply.content[0].text, isError: Boolean(reply.isError) };
  };
  const rows = async (account: string) =>
    (await api.getTransactions(account, DATE, DATE)) as unknown as Row[];
  const payeeOf = async (account: string) =>
    (await api.getPayees()).find((payee) => payee.transfer_acct === account)!.id;
  /** Adds the only row of an account and reads it back. */
  const add = async (account: string, row: object, runTransfers = true) => {
    await api.addTransactions(account, [{ date: DATE, amount: -1000, ...row }] as never, {
      learnCategories: false,
      runTransfers,
    });
    return (await rows(account))[0];
  };

  beforeAll(async () => {
    await initTestEngine();
    registerAllTools({
      tool: (name: string, _d: string, _s: unknown, _a: unknown, handler: never) => {
        tools.set(name, handler);
      },
    } as never);
  }, 60_000);

  beforeEach(async () => {
    await createFreshBudget(async () => {
      checking = await api.createAccount({ name: 'Checking' } as never, 0);
      savings = await api.createAccount({ name: 'Savings' } as never, 0);
      old = await api.createAccount({ name: 'Old' } as never, 0);
      loan = await api.createAccount({ name: 'Loan', offbudget: true } as never, 0);
      house = await api.createAccount({ name: 'House', offbudget: true } as never, 0);
      const group = await api.createCategoryGroup({ name: 'Home' } as never);
      food = await api.createCategory({ name: 'Food', group_id: group } as never);
    });
  }, 60_000);

  afterAll(async () => {
    await shutdownTestEngine();
  });

  describe.each(['recategorize_transaction', 'update_transaction'])('%s', (tool) => {
    const categorize = (id: string) => call(tool, { transaction_id: id, category: 'Food' });

    it('refuses a transfer between two accounts on the same side of the budget', async () => {
      const inside = await add(checking, { payee: await payeeOf(savings) });
      const outside = await add(loan, { payee: await payeeOf(house) });

      for (const [row, account] of [[inside, checking], [outside, loan]] as const) {
        const reply = await categorize(row.id);
        expect(reply.isError).toBe(true);
        expect(reply.text).toMatch(/same side of your budget.*cannot be given one/);
        expect(await rows(account)).toEqual([row]);
      }
    }, 60_000);

    it('refuses a row that names an account and has no matching row, and links nothing', async () => {
      const row = await add(checking, { payee: await payeeOf(savings) }, false);

      expect((await categorize(row.id)).isError).toBe(true);
      expect(await rows(savings)).toHaveLength(0);
    }, 60_000);

    it('refuses the parent of a split and takes one of its parts', async () => {
      const split = await add(checking, {
        payee_name: 'Shop',
        subtransactions: [{ amount: -400 }, { amount: -600 }],
      });

      const parent = await categorize(split.id);
      expect(parent.isError).toBe(true);
      expect(parent.text).toMatch(/To categorize a part/);
      expect((await categorize(split.subtransactions![0].id)).isError).toBe(false);
    }, 60_000);

    it('still categorizes a purchase, and a transfer that leaves the budget', async () => {
      const transfer = await add(checking, { payee: await payeeOf(loan) });
      const purchase = await add(savings, { payee_name: 'Shop' });

      for (const [row, account] of [[transfer, checking], [purchase, savings]] as const) {
        expect((await categorize(row.id)).isError).toBe(false);
        expect((await rows(account))[0].category).toBe(food);
      }
    }, 60_000);

    it('refuses a transfer with an account that has since been closed', async () => {
      const row = await add(checking, { payee: await payeeOf(old) });
      await api.closeAccount(old, savings);

      const reply = await categorize(row.id);

      expect((await rows(checking))[0].category).toBeNull();
      expect(reply.isError).toBe(true);
    }, 60_000);
  });

  it('update_transaction judges the payee the same call sets', async () => {
    const purchase = await add(checking, { payee_name: 'Shop' });
    const payee = await payeeOf(savings);
    const refused = await call('update_transaction', {
      transaction_id: purchase.id,
      payee,
      category: 'Food',
      notes: 'x',
    });
    expect(refused.isError).toBe(true);
    expect(await rows(checking)).toEqual([purchase]);

    await call('update_transaction', { transaction_id: purchase.id, payee });
    expect((await rows(checking))[0].transfer_id).not.toBeNull();
    const back = await call('update_transaction', {
      transaction_id: purchase.id,
      payee: 'Shop',
      category: 'Food',
    });
    expect(back.isError).toBe(false);
    expect((await rows(checking))[0].category).toBe(food);
  }, 60_000);

  it('update_payee refuses the payee of an account and still renames another', async () => {
    const reply = await call('update_payee', { payee: 'Savings', name: 'Nest egg' });
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/nothing was changed.*update_account/);

    await call('create_payee', { name: 'Kiosk' });
    expect((await call('update_payee', { payee: 'Kiosk', name: 'Corner' })).isError).toBe(false);
    expect((await api.getPayees()).map((payee) => payee.name)).toContain('Corner');
  }, 60_000);

  it('create_transfer refuses the same account on both sides', async () => {
    const reply = await call('create_transfer', {
      from_account: 'Checking',
      to_account: checking,
      amount: 10,
      date: DATE,
    });
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/same account. Nothing was created/);
    expect(await rows(checking)).toHaveLength(0);
  }, 60_000);
});
