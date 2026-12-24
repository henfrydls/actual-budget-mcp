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
import { registerUpdateTransaction } from '../../write/update-transaction.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';
const DATE = '2026-12-01';

type Row = {
  id: string;
  amount: number;
  payee: string | null;
  notes: string | null;
  cleared: boolean;
  reconciled: boolean;
  transfer_id: string | null;
  subtransactions?: Row[];
};
type Reply = { isError?: boolean; content: Array<{ text: string }> };

/** What one transaction_id refuses, as a list already did (#341, #342). */
describe.skipIf(skip)('update_transaction with one transaction_id', () => {
  let handler: (args: unknown) => Promise<Reply>;
  let checking = '';
  let savings = '';
  let old = '';

  const update = async (transaction_id: string, fields: object) => {
    const reply = await handler({ transaction_id, ...fields });
    return { text: reply.content[0].text, isError: Boolean(reply.isError) };
  };
  const rows = async (account = checking) =>
    (await api.getTransactions(account, DATE, DATE)) as unknown as Row[];
  const payeeOf = async (account: string) =>
    (await api.getPayees()).find((payee) => payee.transfer_acct === account)!.id;
  /** Adds the only row of the account and reads it back. */
  const add = async (row: object = {}) => {
    await api.addTransactions(
      checking,
      [{ date: DATE, amount: -1000, payee_name: 'Shop', ...row }] as never,
      { learnCategories: false, runTransfers: true },
    );
    return (await rows())[0];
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
      old = await api.createAccount({ name: 'Old' } as never, 0);
    });
  }, 60_000);

  afterAll(async () => {
    await shutdownTestEngine();
  });

  describe('a payee that is only the name of an account (#341)', () => {
    it.each(['Savings', ' savings ', 'the account id'])(
      'refuses %j, creates no payee and leaves the row',
      async (given) => {
        const row = await add();
        const payees = await api.getPayees();

        const reply = await update(row.id, {
          payee: given === 'the account id' ? savings : given,
          notes: 'x',
        });

        expect(reply.isError).toBe(true);
        expect(reply.text).toMatch(/"Savings" is one of your accounts.*nothing was updated/);
        expect(await api.getPayees()).toEqual(payees);
        expect(await rows()).toEqual([row]);
        expect(await rows(savings)).toHaveLength(0);
      },
      60_000,
    );

    it('gives a payee that does make the transfer', async () => {
      const row = await add();
      const refused = await update(row.id, { payee: 'Savings' });
      const payee = /call again with payee: "([^"]+)"/.exec(refused.text)![1];

      expect((await update(row.id, { payee })).isError).toBe(false);

      const [there] = await rows(savings);
      expect(there).toMatchObject({ amount: 1000, transfer_id: row.id });
      expect((await rows())[0].transfer_id).toBe(there.id);

      const again = await update(row.id, { payee: 'Savings' });
      expect(again.text).toMatch(/already a transfer to it/);
      expect(await rows(savings)).toEqual([there]);
    }, 60_000);

    it('gives the id of each account when two share the name', async () => {
      const other = await api.createAccount({ name: 'Savings' } as never, 0);
      const row = await add();

      const reply = await update(row.id, { payee: 'Savings' });

      expect(reply.text).toContain(await payeeOf(savings));
      expect(reply.text).toContain(await payeeOf(other));
    }, 60_000);

    it('offers no transfer to its own account or to a closed one', async () => {
      await api.addTransactions(old, [{ date: DATE, amount: 500, payee_name: 'Shop' }] as never);
      await api.closeAccount(old, savings);
      const row = await add();

      const own = await update(row.id, { payee: 'Checking' });
      const closed = await update(row.id, { payee: 'Old' });

      expect(own.text).toMatch(/is in that account/);
      expect(closed.text).toMatch(/account is closed/);
      expect(own.text + closed.text).not.toMatch(/call again/);
      expect(await rows()).toEqual([row]);
    }, 60_000);

    it('uses an ordinary payee that has the same name', async () => {
      const shop = await api.createPayee({ name: 'Savings' });
      const row = await add();

      expect((await update(row.id, { payee: 'Savings' })).isError).toBe(false);
      expect((await rows())[0]).toMatchObject({ payee: shop, transfer_id: null });
    }, 60_000);

    it('says so when it did, and gives the id that makes the transfer', async () => {
      const shop = await api.createPayee({ name: 'Savings' });
      const row = await add();

      const reply = await update(row.id, { payee: ' savings ' });

      expect(reply.isError).toBe(false);
      expect(reply.text).toMatch(/both an ordinary payee and one of your accounts.*not a transfer/);
      expect((await rows())[0]).toMatchObject({ payee: shop, transfer_id: null });
      const payee = /call again with payee: "([^"]+)"/.exec(reply.text)![1];
      const moved = await update(row.id, { payee });
      expect(moved.text).not.toMatch(/Note:/);
      expect(await rows(savings)).toMatchObject([{ amount: 1000, transfer_id: row.id }]);
    }, 60_000);

    it('says nothing when the ordinary payee was given by id, or no account has the name', async () => {
      const shop = await api.createPayee({ name: 'Savings' });
      const row = await add();

      for (const payee of [shop, 'Shop', 'Brand new']) {
        const reply = await update(row.id, { payee });
        expect(reply.isError).toBe(false);
        expect(reply.text).not.toMatch(/Note:/);
      }
    }, 60_000);

    it('leaves its own account and closed ones out of what it says', async () => {
      await api.addTransactions(old, [{ date: DATE, amount: 500, payee_name: 'Shop' }] as never);
      await api.closeAccount(old, savings);
      const other = await api.createAccount({ name: 'Checking' } as never, 0);
      await api.createPayee({ name: 'Old' });
      await api.createPayee({ name: 'Checking' });
      const row = await add();

      const closed = await update(row.id, { payee: 'Old' });
      const twin = await update(row.id, { payee: 'Checking' });
      expect([closed.isError, twin.isError]).toEqual([false, false]);
      expect(closed.text).not.toMatch(/Note:/);
      expect(twin.text).toContain(`call again with payee: "${await payeeOf(other)}".`);
      expect(twin.text).not.toContain(await payeeOf(checking));

      await api.deleteAccount(other);
      const own = await update(row.id, { payee: 'Checking' });
      expect(own.isError).toBe(false);
      expect(own.text).not.toMatch(/Note:/);
    }, 60_000);
  });

  describe('cleared (#342)', () => {
    it('refuses to unclear a reconciled transaction, before creating a payee', async () => {
      const row = await add({ cleared: true, reconciled: true });
      const payees = await api.getPayees();

      const reply = await update(row.id, { cleared: false, payee: 'Brand new' });

      expect(reply.isError).toBe(true);
      expect(reply.text).toMatch(/is reconciled, so it has to stay cleared. Nothing was updated/);
      expect(await rows()).toEqual([row]);
      expect(await api.getPayees()).toEqual(payees);
      expect((await update(row.id, { cleared: true, notes: 'x' })).isError).toBe(false);
    }, 60_000);

    it('refuses a part of a split and names the split, which does take it', async () => {
      const split = await add({
        cleared: true,
        subtransactions: [{ amount: -400 }, { amount: -600 }],
      });

      const reply = await update(split.subtransactions![0].id, { cleared: false });
      expect(reply.isError).toBe(true);
      expect(reply.text).toContain(`Pass ${split.id} instead`);
      expect(await rows()).toEqual([split]);

      expect((await update(split.id, { cleared: false })).isError).toBe(false);
      const [after] = await rows();
      expect([after, ...after.subtransactions!].map((r) => r.cleared)).toEqual([false, false, false]);
    }, 60_000);

    it('still clears and unclears an ordinary transaction', async () => {
      const row = await add();
      for (const cleared of [true, false]) {
        expect((await update(row.id, { cleared })).isError).toBe(false);
        expect((await rows())[0].cleared).toBe(cleared);
      }
    }, 60_000);
  });
});
