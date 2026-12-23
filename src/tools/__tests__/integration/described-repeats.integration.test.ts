import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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

type Reply = { isError?: boolean; content: Array<{ text: string }> };

/**
 * What the descriptions say about repeats and about what is left alone.
 *
 * A model decides from them whether to look before it creates, so they have to
 * stay true of the engine and not only of this server.
 */
describe.skipIf(skip)('what the descriptions promise', () => {
  const tools = new Map<string, (args: unknown, extra: unknown) => Promise<Reply>>();
  const call = (name: string, args: unknown) => tools.get(name)!(args, {});

  beforeAll(async () => {
    await initTestEngine();
    registerAllTools({
      tool: (name: string, _d: string, _s: unknown, _a: unknown, handler: never) => {
        tools.set(name, handler);
      },
    } as never);
    await createFreshBudget(async () => {
      await api.createAccount({ name: 'Checking' } as never, 0);
      await api.createCategoryGroup({ name: 'Home' } as never);
      await api.createCategoryGroup({ name: 'Trips' } as never);
    }, 'described-repeats');
  }, 60_000);

  afterAll(async () => {
    await shutdownTestEngine();
  });

  it('create_category refuses a repeat in its group and allows it in another', async () => {
    expect((await call('create_category', { name: 'Food', group: 'Home' })).isError).toBeFalsy();
    expect((await call('create_category', { name: 'food', group: 'Home' })).isError).toBe(true);
    expect((await call('create_category', { name: 'Food', group: 'Trips' })).isError).toBeFalsy();
  }, 60_000);

  it('create_payee and update_payee leave two payees with one name', async () => {
    const named = async (name: string) =>
      (await api.getPayees()).filter((payee) => payee.name === name).length;

    await call('create_payee', { name: 'Shop' });
    await call('create_payee', { name: 'Shop' });
    expect(await named('Shop')).toBe(2);

    await call('create_payee', { name: 'Cafe' });
    await call('create_payee', { name: 'Kiosk' });
    await call('update_payee', { payee: 'Kiosk', name: 'Cafe' });
    expect(await named('Cafe')).toBe(2);
  }, 60_000);

  it('create_rule saves a repeat, and leaves earlier transactions alone', async () => {
    await call('create_transaction', {
      account: 'Checking',
      amount: -5,
      payee: 'Bakery',
      date: '2026-12-01',
    });
    const rule = {
      condition_field: 'payee',
      condition_op: 'is',
      condition_value: 'Bakery',
      action_field: 'notes',
      action_value: 'bread',
    };
    await call('create_rule', rule);
    await call('create_rule', rule);
    await call('create_transaction', {
      account: 'Checking',
      amount: -6,
      payee: 'Bakery',
      date: '2026-12-02',
    });

    const account = (await api.getAccounts())[0].id;
    const rows = await api.getTransactions(account, '2026-12-01', '2026-12-31');
    const notes = (date: string) => rows.find((row) => row.date === date)?.notes;
    expect(await api.getRules()).toHaveLength(2);
    expect(notes('2026-12-01')).toBeFalsy();
    expect(notes('2026-12-02')).toBe('bread');
  }, 60_000);
});
