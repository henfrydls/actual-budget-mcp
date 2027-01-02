import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});
vi.mock('../../../connection.js', () => ({
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import { initTestEngine, shutdownTestEngine, createFreshBudget, api } from './actual-engine.js';
import { registerAllResources } from '../../../resources.js';
import { registerAllTools } from '../../index.js';
import { resolveDate } from '../../../utils/dates.js';

type Handler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ text: string }>;
  isError?: boolean;
}>;

/** Findings of the review that were too small for a file of their own. */
describe.skipIf(process.env.SKIP_ACTUAL_INTEGRATION === '1')('small fixes', () => {
  const tools = new Map<string, Handler>();
  const resources = new Map<string, () => Promise<{ contents: Array<{ text: string }> }>>();
  let checking = '';
  let savings = '';
  let food = '';

  const ask = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await tools.get(name)!(args);
    return { text: reply.content[0].text, isError: Boolean(reply.isError) };
  };
  const resource = async (name: string) => (await resources.get(name)!()).contents[0].text;
  const names = async () => (await api.getAccounts()).map((a) => a.name).sort();

  beforeAll(async () => {
    await initTestEngine();
    registerAllTools({ tool: (...a: unknown[]) => tools.set(a[0] as string, a.at(-1) as Handler) } as never);
    registerAllResources({
      tool: () => {},
      resource: (...a: unknown[]) => resources.set(a[0] as string, a.at(-1) as never),
    } as never);
  }, 60_000);
  afterAll(shutdownTestEngine);
  beforeEach(async () => {
    await createFreshBudget(async () => {
      checking = await api.createAccount({ name: 'Checking' } as never, 100000);
      savings = await api.createAccount({ name: 'Savings' } as never, 0);
      const group = await api.createCategoryGroup({ name: 'Living' } as never);
      food = await api.createCategory({ name: 'Food', group_id: group } as never);
    }, 'small');
  }, 60_000);

  it('a refused update leaves no new payee behind', async () => {
    await api.addTransactions(checking, [{ date: '2026-12-01', amount: -500 }] as never);
    const [row] = await api.getTransactions(checking, '2026-12-01', '2026-12-01');
    const change = { transaction_id: row.id, payee: 'New Shop' };
    expect((await ask('update_transaction', { ...change, category: 'Nope' })).isError).toBe(true);
    expect((await ask('update_transaction', { ...change, date: '2026-02-31' })).isError).toBe(true);
    expect((await api.getPayees()).map((p) => p.name)).not.toContain('New Shop');
    const good = await ask('update_transaction', { ...change, category: 'Food' });
    expect(good.text).toMatch(/Payee → New Shop\n +Category → Food/);
  });

  it('a second account with the same name is refused', async () => {
    const reply = await ask('create_account', { name: ' savings ' });
    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('Another account is already called "Savings"');
    expect(await names()).toEqual(['Checking', 'Savings']);

    await api.updateAccount(savings, { closed: true } as never);
    expect((await ask('create_account', { name: 'Savings' })).text).toContain('it is closed');
  });

  it('no name keeps characters that cannot be seen', async () => {
    const hidden = '\u200b';
    for (const [tool, args] of [
      ['create_account', { name: hidden }],
      ['update_account', { account: 'Savings', name: hidden }],
    ] as const) {
      const reply = await ask(tool, args);
      expect(reply.isError).toBe(true);
      expect(reply.text).toContain('An account needs a name');
    }
    await ask('create_account', { name: `Cash${hidden}` });
    await ask('update_account', { account: 'Savings', name: `${hidden}Pot` });
    expect(await names()).toEqual(['Cash', 'Checking', 'Pot']);
    await ask('update_category', { category: 'Food', name: `Meals${hidden}` });
    expect((await api.getCategories()).find((c) => c.id === food)?.name).toBe('Meals');
  });

  it('the payees of accounts are listed apart, the closed ones not at all', async () => {
    await api.createPayee({ name: 'Shop' });
    await api.createPayee({ name: 'Transfer: not one' });
    await api.updateAccount(checking, { closed: true } as never);
    const ofSavings = (await api.getPayees()).find((p) => p.transfer_acct === savings)!.id;
    for (const text of [(await ask('get_payees')).text, await resource('payees')]) {
      const [ordinary, accounts] = text.split('Your accounts.');
      expect(ordinary).toContain('Shop');
      expect(ordinary).toContain('Transfer: not one');
      expect(ordinary).not.toContain('Savings');
      expect(accounts).toContain(`Savings (${ofSavings})`);
      expect(text).not.toContain('Checking');
    }
  });

  it('update_payee does not take part of a name over the whole name of an account', async () => {
    const payeeNames = async () =>
      (await api.getPayees()).filter((p) => !p.transfer_acct).map((p) => p.name);
    await api.createPayee({ name: 'Savings Bank interest' });
    const refused = await ask('update_payee', { payee: 'Savings', name: 'Other' });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('update_account');
    expect(await payeeNames()).toContain('Savings Bank interest');

    // With the same whole name, it is the shop.
    await api.createPayee({ name: 'Savings' });
    const renamed = await ask('update_payee', { payee: 'Savings', name: 'Other' });
    expect(renamed.text).toBe('Payee renamed: Savings → Other');
    expect(await payeeNames()).toEqual(expect.arrayContaining(['Savings Bank interest', 'Other']));
  });

  it('the accounts resource counts the rows dated ahead, as list_accounts does', async () => {
    await api.addTransactions(checking, [{ date: '2099-01-01', amount: -5000 }] as never);
    expect((await ask('list_accounts')).text).toContain('Checking: 950.00');
    expect(await resource('accounts')).toMatch(/Checking .*: 950\.00/);
  });

  it('reconcile_account says whether its balance counts the uncleared rows', async () => {
    await api.addTransactions(checking, [
      { date: resolveDate(), amount: -5000, cleared: false },
    ] as never);
    const against = async (expected_balance: number, balance_counts: string) =>
      (await ask('reconcile_account', { account: 'Checking', expected_balance, balance_counts })).text;
    expect(await against(1000, 'cleared_only')).toContain('the balance above does not count it');
    expect(await against(950, 'all')).toContain('the balance above counts it');
  });
});
