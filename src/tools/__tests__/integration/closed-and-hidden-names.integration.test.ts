import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});
vi.mock('../../../connection.js', () => ({
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import { initTestEngine, shutdownTestEngine, createFreshBudget, api } from './actual-engine.js';
import { createTransaction } from '../../write/create-transaction.js';
import { createTransactions } from '../../write/create-transactions.js';
import { resolveAccountId, resolveCategoryId } from '../../../utils/resolvers.js';

/** The whole name of something put away is not a part of the name of something else. */
describe.skipIf(process.env.SKIP_ACTUAL_INTEGRATION === '1')('closed and hidden names', () => {
  let closed = '';
  let open = '';
  let hidden = '';
  const count = async () => (await api.getTransactions(open, '2000-01-01', '2099-01-01')).length;

  beforeAll(initTestEngine, 60_000);
  afterAll(shutdownTestEngine);
  beforeEach(async () => {
    await createFreshBudget(async () => {
      closed = await api.createAccount({ name: 'Savings' } as never, 0);
      open = await api.createAccount({ name: 'Savings 2' } as never, 0);
      const group = await api.createCategoryGroup({ name: 'Living' } as never);
      hidden = await api.createCategory({ name: 'Food', group_id: group } as never);
      await api.createCategory({ name: 'Food court', group_id: group } as never);
      await api.addTransactions(closed, [
        { date: '2026-01-01', amount: 5 },
        { date: '2026-01-01', amount: -5 },
      ] as never);
      await api.closeAccount(closed);
      await api.updateCategory(hidden, { hidden: true } as never);
    }, 'put-away');
  });

  it('a closed account is refused by its name, and nothing is written in the other one', async () => {
    const row = { account: 'savings', amount: -5, payee: 'Shop' };
    await expect(createTransaction(row as never)).rejects.toThrow(/"Savings" is closed/);
    const batch = await createTransactions({ transactions: [row] } as never);
    expect(batch.join('\n')).toContain('"Savings" is closed');
    expect(await count()).toBe(0);
  });

  it('a hidden category is too', async () => {
    const row = { account: 'Savings 2', amount: -5, payee: 'Shop', category: 'Food' };
    await expect(createTransaction(row as never)).rejects.toThrow(/"Food" is hidden/);
    const batch = await createTransactions({ transactions: [row] } as never);
    expect(batch.join('\n')).toContain('"Food" is hidden');
    expect(await count()).toBe(0);
  });

  it('both are still found by id, and a part of a name still works', async () => {
    expect(await resolveAccountId(closed)).toBe(closed);
    expect(await resolveCategoryId(hidden)).toBe(hidden);
    expect(await resolveAccountId('savings 2')).toBe(open);
    expect(await resolveAccountId('sav')).toBe(open);
  });

  it('an open one with the same name wins', async () => {
    const again = await api.createAccount({ name: 'Savings' } as never, 0);
    expect(await resolveAccountId('Savings')).toBe(again);
  });
});
