import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return {
    ...actual,
    sync: vi.fn().mockResolvedValue(undefined),
    updateTransaction: vi.fn(actual.updateTransaction),
  };
});

vi.mock('../../../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../connection.js')>()),
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import * as mocked from '@actual-app/api';
import { api, createFreshBudget, initTestEngine, shutdownTestEngine } from './actual-engine.js';
import { registerUpdateTransaction } from '../../write/update-transaction.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';

type Row = {
  id: string;
  date: string;
  amount: number;
  payee: string | null;
  category: string | null;
  notes: string | null;
  cleared: boolean;
  transfer_id: string | null;
  subtransactions?: Row[];
};
type Reply = { isError?: boolean; content: Array<{ text: string }> };

/** The same change to a list of transactions, against the real engine (#298). */
describe.skipIf(skip)('update_transaction with transaction_ids', () => {
  let handler: (args: unknown) => Promise<Reply>;
  let checking = '';
  let savings = '';
  let food = '';

  const update = async (args: object) => {
    const reply = await handler(args);
    return { text: reply.content[0].text, isError: Boolean(reply.isError) };
  };
  const rows = async (account = checking) =>
    ((await api.getTransactions(account, '2026-01-01', '2026-12-31')) as unknown as Row[]).sort(
      (a, b) => a.date.localeCompare(b.date),
    );
  const add = (transactions: object[], runTransfers = true) =>
    api.addTransactions(checking, transactions as never, { learnCategories: false, runTransfers });
  const payeeOf = async (account: string) =>
    (await api.getPayees()).find((payee) => payee.transfer_acct === account)!.id;
  const named = async (name: string) =>
    (await api.getPayees()).filter((payee) => payee.name === name && !payee.transfer_acct);
  /** `n` purchases on consecutive days, and their ids in order. */
  const purchases = async (n: number) => {
    await add(
      Array.from({ length: n }, (_, i) => ({
        date: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
        amount: -100 * (i + 1),
        payee_name: 'SHOP 123',
      })),
    );
    return (await rows()).map((row) => row.id);
  };

  beforeAll(async () => {
    await initTestEngine();
    registerUpdateTransaction({
      tool: (_n: string, _d: string, _s: unknown, _a: unknown, registered: never) => {
        handler = registered;
      },
    } as never);
  }, 60_000);

  beforeEach(async () => {
    await createFreshBudget(async () => {
      checking = await api.createAccount({ name: 'Checking' } as never, 0);
      savings = await api.createAccount({ name: 'Savings' } as never, 0);
      const group = await api.createCategoryGroup({ name: 'Home' } as never);
      food = await api.createCategory({ name: 'Food', group_id: group } as never);
    });
  }, 60_000);

  afterAll(async () => {
    await shutdownTestEngine();
  });

  it('shows the change first and writes nothing, not even a new payee', async () => {
    const ids = await purchases(3);
    const before = await rows();

    const reply = await update({ transaction_ids: ids, payee: 'Corner shop', category: 'Food' });

    expect(reply.isError).toBe(false);
    expect(reply.text).toMatch(/^Nothing was updated yet. This would change 3 transactions:/);
    expect(reply.text).toMatch(/2026-01-01\s+SHOP 123\s+-1\.00\s+SHOP 123 → Corner shop\s+none → Food/);
    expect(reply.text).toMatch(/no payee called "Corner shop", so it would be created/);
    expect(await rows()).toEqual(before);
    expect(await named('Corner shop')).toHaveLength(0);
  }, 60_000);

  it('applies it with confirm, creating the payee once and leaving the rest of each row', async () => {
    const ids = await purchases(3);
    const before = await rows();

    const reply = await update({
      transaction_ids: ids,
      payee: 'Corner shop',
      category: 'Food',
      notes: 'weekly',
      cleared: false,
      confirm: true,
    });

    expect(reply.isError).toBe(false);
    expect(reply.text).toMatch(/^Updated 3 transactions:/);
    const payee = await named('Corner shop');
    expect(payee).toHaveLength(1);
    expect(await rows()).toEqual(
      before.map((row) => ({
        ...row,
        payee: payee[0].id,
        category: food,
        notes: 'weekly',
        cleared: false,
      })),
    );
  }, 60_000);

  it('counts a repeated id once, and leaves alone what already has the value', async () => {
    const [first, second] = await purchases(2);
    await update({ transaction_id: first, category: 'Food' });
    vi.mocked(mocked.updateTransaction).mockClear();

    const shown = await update({ transaction_ids: [first, second, second], category: 'Food' });
    expect(shown.text).toMatch(/would change 1 transaction; 1 already has these values/);
    const done = await update({
      transaction_ids: [first, second, second],
      category: 'Food',
      confirm: true,
    });

    expect(done.text).toMatch(/^Updated 1 transaction:/);
    expect(vi.mocked(mocked.updateTransaction).mock.calls.map(([id]) => id)).toEqual([second]);
    const again = await update({ transaction_ids: [first, second], category: 'Food', confirm: true });
    expect(again.text).toMatch(/Nothing to update: all 2 already/);
  }, 60_000);

  it('writes none when one cannot take the change, and says which and why', async () => {
    const [good] = await purchases(1);
    await add([{ date: '2026-02-01', amount: -500, payee: await payeeOf(savings) }]);
    await add([
      {
        date: '2026-02-02',
        amount: -1000,
        payee_name: 'Mall',
        subtransactions: [{ amount: -400 }, { amount: -600 }],
      },
    ]);
    const before = await rows();
    const [, transfer, split] = before;

    const reply = await update({
      transaction_ids: [good, transfer.id, split.id, 'nope'],
      category: 'Food',
      confirm: true,
    });

    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/3 transactions of 4 cannot take this change, so none was updated/);
    expect(reply.text).toMatch(new RegExp(`${transfer.id} is a transfer between Checking and Savings`));
    expect(reply.text).toMatch(new RegExp(`${split.id} is a split`));
    expect(reply.text).toMatch(/nope does not exist/);
    expect(await rows()).toEqual(before);
  }, 60_000);

  it('checks again when it is confirmed', async () => {
    const ids = await purchases(2);
    expect((await update({ transaction_ids: ids, category: 'Food' })).isError).toBe(false);
    await api.deleteTransaction(ids[1]);

    const reply = await update({ transaction_ids: ids, category: 'Food', confirm: true });

    expect(reply.isError).toBe(true);
    expect((await rows())[0].category).toBeNull();
  }, 60_000);

  it('changes parts of a split and keeps their amounts', async () => {
    await add([
      {
        date: '2026-02-02',
        amount: -1000,
        payee_name: 'Mall',
        subtransactions: [{ amount: -400 }, { amount: -600 }],
      },
    ]);
    const parts = (await rows())[0].subtransactions!;

    await update({ transaction_ids: parts.map((p) => p.id), category: 'Food', confirm: true });

    const [after] = await rows();
    expect(after.amount).toBe(-1000);
    expect(after.subtransactions!.map((p) => [p.id, p.amount, p.category])).toEqual(
      parts.map((p) => [p.id, p.amount, food]),
    );
  }, 60_000);

  it('keeps a reconciled transaction cleared, and says so when it changes another field', async () => {
    const [open] = await purchases(1);
    await add([
      { date: '2026-02-01', amount: -500, payee_name: 'Shop', cleared: true, reconciled: true },
    ]);
    const before = await rows();
    const closed = before[1].id;

    const refused = await update({ transaction_ids: [open, closed], cleared: false, confirm: true });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`${closed} is reconciled, so it has to stay cleared`);
    expect(refused.text).not.toContain(open);
    expect(await rows()).toEqual(before);

    const shown = await update({ transaction_ids: [open, closed], category: 'Food' });
    expect(shown.isError).toBe(false);
    expect(shown.text).toContain('1 of the ones that would change is reconciled.');
    await update({ transaction_ids: [open, closed], category: 'Food', confirm: true });
    expect(await rows()).toEqual(before.map((row) => ({ ...row, category: food })));

    const none = await update({ transaction_ids: [open], notes: 'x' });
    expect(none.text).not.toContain('reconciled');
  }, 60_000);

  it('takes cleared on a split and not on one of its parts', async () => {
    await add([
      {
        date: '2026-02-02',
        amount: -1000,
        payee_name: 'Mall',
        cleared: true,
        subtransactions: [{ amount: -400 }, { amount: -600 }],
      },
    ]);
    const [split] = await rows();

    const part = await update({
      transaction_ids: [split.subtransactions![0].id],
      cleared: false,
      confirm: true,
    });
    expect(part.isError).toBe(true);
    expect(part.text).toContain(`Pass ${split.id} instead`);

    await update({ transaction_ids: [split.id], cleared: false, confirm: true });
    const [after] = await rows();
    expect([after, ...after.subtransactions!].map((row) => row.cleared)).toEqual([false, false, false]);
  }, 60_000);

  it('says when an ordinary payee has the name of an account (#341)', async () => {
    const shop = await api.createPayee({ name: 'Savings' });
    const ids = await purchases(2);
    const before = await rows();
    const args = { transaction_ids: ids, payee: 'Savings' };
    const note = `with transaction_id and payee: "${await payeeOf(savings)}".`;

    const shown = await update(args);
    expect(shown.text).toMatch(/Nothing was updated yet/);
    expect(shown.text).toMatch(/not a transfer/);
    expect(shown.text).toContain(note);
    expect(await rows()).toEqual(before);

    const done = await update({ ...args, confirm: true });
    expect(done.isError).toBe(false);
    expect(done.text).toContain(note);
    expect((await rows()).map((row) => row.payee)).toEqual([shop, shop]);
    expect(await rows(savings)).toHaveLength(0);

    // Rows that got that payee earlier, when a transfer was meant.
    const again = await update(args);
    expect(again.text).toMatch(/Nothing to update/);
    expect(again.text).toContain(note);

    expect((await update({ ...args, payee: shop, notes: 'x' })).text).not.toMatch(/Note:/);
  }, 60_000);

  it('gives no account that none of the list could be a transfer to', async () => {
    await api.createPayee({ name: 'Checking' });
    const ids = await purchases(1);
    const args = { transaction_ids: ids, payee: 'Checking' };
    expect((await update(args)).text).not.toMatch(/Note:/);

    await api.addTransactions(savings, [
      { date: '2026-02-01', amount: -500, payee_name: 'Shop' },
    ] as never);
    const [there] = await rows(savings);
    const mixed = await update({ ...args, transaction_ids: [...ids, there.id] });
    expect(mixed.text).toContain(await payeeOf(checking));
    expect(mixed.text).toMatch(/cannot be a transfer to the account it is in/);
  }, 60_000);

  it('does not change the payee of a transfer, nor make transfers of a list', async () => {
    const ids = await purchases(2);
    await add([{ date: '2026-02-01', amount: -500, payee: await payeeOf(savings) }]);
    const before = await rows();

    const away = await update({ transaction_ids: [before[2].id], payee: 'Shop', confirm: true });
    expect(away.isError).toBe(true);
    expect(away.text).toMatch(/would delete its matching row/);
    for (const payee of ['savings', await payeeOf(savings)]) {
      const into = await update({ transaction_ids: ids, payee, confirm: true });
      expect(into.isError).toBe(true);
      expect(into.text).toMatch(/"Savings" is one of your accounts/);
    }
    expect(await rows()).toEqual(before);
    expect(await rows(savings)).toHaveLength(1);
  }, 60_000);

  it('does not touch a row that names an account and has no matching row', async () => {
    await add([{ date: '2026-02-01', amount: -500, payee: await payeeOf(savings) }], false);
    const [row] = await rows();

    const reply = await update({ transaction_ids: [row.id], notes: 'x', confirm: true });

    expect(reply.isError).toBe(true);
    expect(await rows(savings)).toHaveLength(0);
  }, 60_000);

  it('says which ones changed when it fails half way, and can be repeated', async () => {
    const ids = await purchases(4);
    const real = vi.mocked(mocked.updateTransaction).getMockImplementation()!;
    let calls = 0;
    vi.mocked(mocked.updateTransaction).mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 3) throw new Error('disk trouble');
      return await real(...args);
    });
    const args = { transaction_ids: ids, payee: 'Corner shop', confirm: true };

    const reply = await update(args);
    vi.mocked(mocked.updateTransaction).mockImplementation(real);

    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/^Only 2 of 4 were updated. The error was: .*disk trouble/);
    const [updated, not] = reply.text.split('Not updated:');
    for (const id of ids.slice(0, 2)) expect(updated).toContain(id);
    for (const id of ids.slice(2)) expect(not).toContain(id);

    expect((await update(args)).text).toMatch(/^Updated 2 transactions:/);
    expect(await named('Corner shop')).toHaveLength(1);
  }, 60_000);

  it('does not call a saved change a failure when the error comes after the write', async () => {
    const ids = await purchases(2);
    const real = vi.mocked(mocked.updateTransaction).getMockImplementation()!;
    let calls = 0;
    vi.mocked(mocked.updateTransaction).mockImplementation(async (...args) => {
      const result = await real(...args);
      calls += 1;
      if (calls === 2) throw new Error('late trouble');
      return result;
    });

    const reply = await update({ transaction_ids: ids, category: 'Food', confirm: true });
    vi.mocked(mocked.updateTransaction).mockImplementation(real);

    expect((await rows()).map((row) => row.category)).toEqual([food, food]);
    expect(reply.isError).toBe(false);
    expect(reply.text).toMatch(/All of them were saved.*Do not repeat it/);
  }, 60_000);

  it('takes one id or a list, and only fields that make sense for a list', async () => {
    const ids = await purchases(2);
    const before = await rows();
    const refused = [
      [{ category: 'Food' }, /either transaction_id or transaction_ids/],
      [{ transaction_ids: [], category: 'Food' }, /either transaction_id or transaction_ids/],
      [{ transaction_id: ids[0], transaction_ids: ids, category: 'Food' }, /not both/],
      [{ transaction_ids: ids, amount: -5 }, /one transaction at a time/],
      [{ transaction_ids: ids, date: 'today' }, /one transaction at a time/],
      [{ transaction_ids: ids }, /No fields to update/],
      [{ transaction_ids: ids, payee: ' ' }, /cannot be blank/],
      [{ transaction_ids: Array.from({ length: 101 }, (_, i) => `id-${i}`), notes: 'x' }, /101 .* more than the 100/],
    ] as const;
    for (const [args, why] of refused) {
      const reply = await update({ ...args, confirm: true });
      expect(reply.isError).toBe(true);
      expect(reply.text).toMatch(why);
    }
    expect(await rows()).toEqual(before);
  }, 60_000);

  it('still changes one transaction at once, with no confirm', async () => {
    const [id] = await purchases(1);

    const reply = await update({ transaction_id: id, category: 'Food', date: '2026-03-01' });

    expect(reply.isError).toBe(false);
    expect((await rows())[0]).toMatchObject({ category: food, date: '2026-03-01' });
  }, 60_000);

  it('takes a hundred', async () => {
    const ids = await purchases(100);

    const reply = await update({ transaction_ids: ids, category: 'Food', confirm: true });

    expect(reply.text).toMatch(/^Updated 100 transactions:/);
    expect((await rows()).every((row) => row.category === food)).toBe(true);
  }, 60_000);
});
