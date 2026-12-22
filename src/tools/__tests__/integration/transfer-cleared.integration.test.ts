import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('../../../connection.js', () => ({
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import { initTestEngine, shutdownTestEngine, createFreshBudget, api } from './actual-engine.js';
import { registerCreateTransfer } from '../../write/create-transfer.js';
import { registerCreateTransactions } from '../../write/create-transactions.js';
import { registerCreateTransaction } from '../../write/create-transaction.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';
const DATE = '2026-06-05';

type Row = {
  id: string; amount: number; notes: string | null; cleared: boolean;
  category: string | null; transfer_id: string | null; subtransactions?: Row[];
};

function toolOf(register: (server: never) => void) {
  let handler: (args: unknown) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
  register({ tool: (...a: unknown[]) => { handler = a.at(-1) as never; } } as never);
  return async (args: unknown) => {
    const reply = await handler(args);
    expect(reply.isError, reply.content[0].text).toBeFalsy();
    return reply.content[0].text;
  };
}
const createTransfer = toolOf(registerCreateTransfer);
const createBatch = toolOf(registerCreateTransactions);
const createOne = toolOf(registerCreateTransaction);

/** #304. The engine writes the matching row with `cleared: false`, always. */
describe.skipIf(skip)('both sides of a transfer are marked the same way (#304)', () => {
  let checking = '';
  let card = '';
  let fund = '';
  let food = '';

  const rows = async (account: string) =>
    (await api.getTransactions(account, DATE, DATE)) as unknown as Row[];
  const flags = async (account: string) => (await rows(account)).map((r) => r.cleared);

  async function budget() {
    await createFreshBudget(async () => {
      checking = await api.createAccount({ name: 'Checking' } as never, 0);
      card = await api.createAccount({ name: 'Card' } as never, 0);
      fund = await api.createAccount({ name: 'Fund', offbudget: true } as never, 0);
      const group = await api.createCategoryGroup({ name: 'G' } as never);
      food = await api.createCategory({ name: 'Food', group_id: group } as never);
    });
  }

  beforeAll(async () => { await initTestEngine(); }, 60_000);
  afterAll(async () => { await shutdownTestEngine(); });

  it('create_transfer clears both sides unless told otherwise', async () => {
    await budget();
    const text = await createTransfer({ from_account: 'Checking', to_account: 'Card', amount: 50, date: DATE, notes: 'June' });

    expect(await flags(checking)).toEqual([true]);
    expect(await flags(card)).toEqual([true]);
    expect(text).toMatch(/Cleared: both sides/);

    // Nothing else moved: still one linked pair, same amounts, same note.
    const [from] = await rows(checking);
    const [to] = await rows(card);
    expect([from.amount, to.amount]).toEqual([-5000, 5000]);
    expect([from.notes, to.notes]).toEqual(['June', 'June']);
    expect([from.transfer_id, to.transfer_id]).toEqual([to.id, from.id]);
  });

  it('create_transfer with cleared: false clears neither', async () => {
    await budget();
    const text = await createTransfer({ from_account: 'Checking', to_account: 'Card', amount: 50, date: DATE, cleared: false });

    expect(await flags(checking)).toEqual([false]);
    expect(await flags(card)).toEqual([false]);
    expect(text).toMatch(/Cleared: neither side/);
  });

  it('keeps the note the caller wrote when a rule gave the other side its own', async () => {
    await budget();
    await api.createRule({
      stage: null, conditionsOp: 'and',
      conditions: [{ field: 'account', op: 'is', value: card }],
      actions: [{ op: 'set', field: 'notes', value: 'card payment' }],
    } as never);
    const text = await createTransfer({ from_account: 'Checking', to_account: 'Card', amount: 50, date: DATE, notes: 'June' });

    const [from] = await rows(checking);
    const [to] = await rows(card);
    expect(from.notes).toBe('June');
    expect(to.notes).toBe('card payment');
    expect([from.cleared, to.cleared]).toEqual([true, false]);
    expect(text).toMatch(/Cleared: only Checking, not Card/);
  });

  it('leaves the matching row alone when a rule leaves the first one uncleared', async () => {
    await budget();
    await api.createRule({
      stage: null, conditionsOp: 'and',
      conditions: [{ field: 'account', op: 'is', value: checking }],
      actions: [{ op: 'set', field: 'cleared', value: false }],
    } as never);
    const text = await createTransfer({ from_account: 'Checking', to_account: 'Card', amount: 50, date: DATE });

    expect(await flags(checking)).toEqual([false]);
    expect(await flags(card)).toEqual([false]);
    expect(text).toMatch(/Cleared: neither side/);
  });

  it('clears every matching row when a rule splits the transfer', async () => {
    await budget();
    await api.createRule({
      stage: null, conditionsOp: 'and',
      conditions: [{ field: 'notes', op: 'is', value: 'halves' }],
      actions: [
        { op: 'set-split-amount', value: 50, options: { splitIndex: 1, method: 'fixed-percent' } },
        { op: 'set-split-amount', value: 50, options: { splitIndex: 2, method: 'fixed-percent' } },
      ],
    } as never);
    const text = await createTransfer({ from_account: 'Checking', to_account: 'Card', amount: 50, date: DATE, notes: 'halves' });

    const [parent] = await rows(checking);
    expect(parent.subtransactions).toHaveLength(2);
    expect(parent.subtransactions!.map((s) => s.amount)).toEqual([-2500, -2500]);
    expect(parent.amount).toBe(-5000);
    expect(await flags(card)).toEqual([true, true]);
    expect(text).toMatch(/Cleared: both sides/);
  });

  it('create_transactions marks the other side as the row says, and touches nothing else', async () => {
    await budget();
    const text = await createBatch({
      transactions: [
        { account: 'Checking', amount: -10, payee: 'Card', date: DATE, cleared: true },
        { account: 'Checking', amount: -20, payee: 'Card', date: DATE },
        { account: 'Checking', amount: -30, payee: 'Shop', category: 'Food', date: DATE, cleared: true },
      ],
    });

    const byAmount = Object.fromEntries((await rows(card)).map((r) => [r.amount, r.cleared]));
    expect(byAmount).toEqual({ 1000: true, 2000: false });
    expect(text).toMatch(/Marked cleared on both sides: row 1\./);
    expect(text).toMatch(/Not marked cleared on either side: row 2\./);
  });

  it('keeps the category of a transfer that leaves the budget', async () => {
    await budget();
    const text = await createBatch({
      transactions: [
        { account: 'Checking', amount: -10, payee: 'Fund', category: 'Food', date: DATE, cleared: true },
      ],
    });

    expect(await flags(fund)).toEqual([true]);
    expect((await rows(checking))[0].category).toBe(food);
    expect(text).toMatch(/Marked cleared on both sides\./);
  });

  it('create_transaction does the same when its payee is an account', async () => {
    await budget();
    const text = await createOne({ account: 'Checking', amount: -10, payee: 'Card', date: DATE, cleared: true });
    expect(await flags(checking)).toEqual([true]);
    expect(await flags(card)).toEqual([true]);
    expect(text).toMatch(/Cleared: {2}both sides/);

    const plain = await createOne({ account: 'Checking', amount: -11, payee: 'Card', date: DATE });
    expect(plain).not.toMatch(/Cleared:/);
    expect((await rows(card)).find((r) => r.amount === 1100)!.cleared).toBe(false);
  });
});
