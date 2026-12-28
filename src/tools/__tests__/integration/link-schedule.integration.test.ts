import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('../../../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../connection.js')>()),
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import {
  api,
  createFreshBudget,
  initTestEngine,
  shutdownTestEngine,
  testInternal,
} from './actual-engine.js';
import { registerUpdateTransaction } from '../../write/update-transaction.js';
import { registerGetSchedules } from '../../read/get-schedules.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';
const DATE = '2026-06-01';

type Row = {
  id: string;
  amount: number;
  payee: string | null;
  schedule?: string | null;
  transfer_id: string | null;
  subtransactions?: Row[];
};
type Reply = { isError?: boolean; content: Array<{ text: string }> };

/** Linking transactions to a schedule, against the engine (#297). */
describe.skipIf(skip)('update_transaction with schedule', () => {
  let handler: (args: unknown) => Promise<Reply>;
  let list: () => Promise<Reply>;
  let checking = '';
  let savings = '';
  let rent = '';
  let gym = '';

  const update = async (args: object) => {
    const reply = await handler(args);
    return { text: reply.content[0].text, isError: Boolean(reply.isError) };
  };
  const rows = async (account = checking) =>
    (await api.getTransactions(account, DATE, DATE)) as unknown as Row[];
  const add = async (row: object = {}) => {
    const before = new Set((await rows()).map((r) => r.id));
    await api.addTransactions(
      checking,
      [{ date: DATE, amount: -1000, payee_name: 'Shop', ...row }] as never,
      { learnCategories: false, runTransfers: true },
    );
    return (await rows()).find((r) => !before.has(r.id))!;
  };
  /** A schedule far ahead, so that the engine's daily service leaves it alone. */
  const schedule = (name: string | null) =>
    testInternal().send('schedule/create' as never, {
      schedule: { name, posts_transaction: false },
      conditions: [
        { field: 'date', op: 'isapprox', value: '2032-01-05' },
        { field: 'amount', op: 'isapprox', value: -987654 },
      ],
    } as never) as Promise<string>;
  const transfer = async () => {
    const payee = (await api.getPayees()).find((p) => p.transfer_acct === savings)!.id;
    return await add({ payee_name: undefined, payee });
  };

  beforeAll(async () => {
    await initTestEngine();
    const register = (keep: (fn: never) => void) =>
      ({ tool: (...args: unknown[]) => keep(args.at(-1) as never) }) as never;
    registerUpdateTransaction(register((fn) => (handler = fn)));
    registerGetSchedules(register((fn) => (list = fn)));
  }, 60_000);

  beforeEach(async () => {
    await createFreshBudget(async () => {
      checking = await api.createAccount({ name: 'Checking' } as never, 0);
      savings = await api.createAccount({ name: 'Savings' } as never, 0);
    });
    rent = await schedule('Rent');
    gym = await schedule('Gym');
  }, 60_000);

  afterAll(async () => {
    await shutdownTestEngine();
  });

  it('links by name or id, says what it had, and changes nothing else', async () => {
    const row = await add();
    const [plan] = (await api.getSchedules()).filter((s) => s.id === rent);

    const first = await update({ transaction_id: row.id, schedule: ' rent ' });
    expect(first.text).toContain('Schedule → Rent (it was linked to none)');
    expect(await rows()).toEqual([{ ...row, schedule: rent }]);

    const moved = await update({ transaction_id: row.id, schedule: gym });
    expect(moved.text).toContain('Schedule → Gym (it was linked to Rent)');
    const same = await update({ transaction_id: row.id, schedule: 'Gym' });
    expect(same.text).toContain('Schedule → Gym (as it already was)');

    const off = await update({ transaction_id: row.id, schedule: null });
    expect(off.text).toContain('Schedule → none (it was linked to Gym)');
    expect(await rows()).toEqual([row]);
    expect((await api.getSchedules()).find((s) => s.id === rent)).toEqual(plan);
  }, 60_000);

  it('refuses a schedule that is not there, before anything is written', async () => {
    const row = await add();
    const payees = await api.getPayees();

    for (const wrong of ['nope', 'Ren', '3f0f4c1e-0000-4000-8000-000000000000', ' ']) {
      for (const which of [{ transaction_id: row.id }, { transaction_ids: [row.id], confirm: true }]) {
        const reply = await update({ ...which, schedule: wrong, payee: 'Brand new', notes: 'x' });
        expect(reply.isError).toBe(true);
        expect(reply.text).toMatch(/Nothing was updated/);
      }
    }
    expect((await update({ transaction_id: row.id, schedule: 'nope' })).text).toMatch(
      /There are: .*(Rent, Gym|Gym, Rent)/,
    );
    expect(await rows()).toEqual([row]);
    expect(await api.getPayees()).toEqual(payees);
  }, 60_000);

  it('links the past payments of a finished schedule, and one with no name by its id', async () => {
    await testInternal().send('schedule/update' as never, {
      schedule: { id: rent, completed: true },
    } as never);
    const unnamed = await schedule(null);
    const row = await add();

    expect((await update({ transaction_id: row.id, schedule: 'Rent' })).text).toContain(
      'Rent (finished)',
    );
    expect((await list()).content[0].text).toContain(`id: ${unnamed}`);
    const reply = await update({ transaction_id: row.id, schedule: unnamed });
    expect(reply.text).toContain('it was linked to Rent');
    expect((await rows())[0].schedule).toBe(unnamed);
  }, 60_000);

  it('asks for the id when two schedules share a name', async () => {
    // The engine refuses a second one with the name, and a sync can bring it.
    const spy = vi.spyOn(await import('@actual-app/api'), 'getSchedules').mockResolvedValue([
      { id: rent, name: 'Rent' },
      { id: gym, name: 'rent' },
    ] as never);
    try {
      const row = await add();
      const reply = await update({ transaction_id: row.id, schedule: 'Rent' });
      expect(reply.isError).toBe(true);
      expect(reply.text).toContain(rent);
      expect(reply.text).toContain(gym);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it('links both sides of a transfer and says so', async () => {
    const row = await transfer();

    const on = await update({ transaction_id: row.id, schedule: 'Rent' });
    expect(on.text).toMatch(/transfer, and its other side, in Savings, was linked too/);
    expect((await rows())[0].schedule).toBe(rent);
    expect((await rows(savings))[0].schedule).toBe(rent);

    const again = await update({ transaction_id: row.id, schedule: 'Rent' });
    expect(again.text).not.toMatch(/other side/);

    const off = await update({ transaction_id: row.id, schedule: null });
    expect(off.text).toMatch(/in Savings, was unlinked too/);
    expect((await rows(savings))[0].schedule ?? null).toBeNull();
    expect((await rows())[0].transfer_id).toBe((await rows(savings))[0].id);
  }, 60_000);

  it('links a split as a whole, and not one of its parts', async () => {
    const split = await add({ subtransactions: [{ amount: -400 }, { amount: -600 }] });
    const [part] = split.subtransactions!;

    for (const which of [{ transaction_id: part.id }, { transaction_ids: [part.id] }]) {
      const reply = await update({ ...which, schedule: 'Rent' });
      expect(reply.isError).toBe(true);
      expect(reply.text).toContain(`Pass ${split.id} instead`);
    }
    expect(await rows()).toEqual([split]);

    expect((await update({ transaction_id: split.id, schedule: 'Rent' })).isError).toBe(false);
    const [after] = await rows();
    expect(after.schedule).toBe(rent);
    expect(after.subtransactions!.map((r) => r.amount)).toEqual([-400, -600]);

    // Linked by something else, it can still be undone, and keeps its amount.
    await api.updateTransaction(part.id, { schedule: gym, amount: -400 } as never);
    expect((await update({ transaction_id: part.id, schedule: null })).isError).toBe(false);
    const parts = (await rows())[0].subtransactions!;
    expect(parts.map((r) => [r.amount, r.schedule ?? null])).toEqual([
      [-400, null],
      [-600, null],
    ]);
  }, 60_000);

  it('links a reconciled transaction, as it takes any other field', async () => {
    const row = await add({ cleared: true, reconciled: true });
    expect((await update({ transaction_id: row.id, schedule: 'Rent' })).isError).toBe(false);
    expect(await rows()).toEqual([{ ...row, schedule: rent }]);
  }, 60_000);

  it('previews a list, then links it', async () => {
    const one = await add();
    const two = await add();
    const three = await transfer();
    await update({ transaction_id: two.id, schedule: 'Gym' });
    const before = await rows();
    const args = { transaction_ids: [one.id, two.id, three.id], schedule: 'Rent' };

    const shown = await update(args);
    expect(shown.text).toMatch(/Nothing was updated yet. This would change 3 transactions/);
    expect(shown.text).toContain('none → Rent');
    expect(shown.text).toContain('Gym → Rent');
    expect(shown.text).toMatch(/1 of them is a transfer, and its other side gets the same schedule/);
    expect(await rows()).toEqual(before);

    const done = await update({ ...args, confirm: true });
    expect(done.isError).toBe(false);
    expect((await rows()).map((row) => row.schedule)).toEqual([rent, rent, rent]);
    expect((await rows(savings))[0].schedule).toBe(rent);

    const both = await update({
      transaction_ids: [three.id, (await rows(savings))[0].id],
      schedule: null,
    });
    expect(both.text).toContain('Rent → none');
    expect(both.text).not.toMatch(/other side/);
  }, 60_000);

  it('does not go with apply_rules', async () => {
    const row = await add();
    const reply = await update({ transaction_ids: [row.id], apply_rules: 'all', schedule: 'Rent' });
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/does not go with schedule/);
  }, 60_000);
});
