import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
  getInternal: () => testInternal(),
}));

import * as mocked from '@actual-app/api';
import {
  api,
  createFreshBudget,
  initTestEngine,
  shutdownTestEngine,
  testInternal,
} from './actual-engine.js';
import { transactionsQuery } from '../../../utils/transaction-query.js';
import { registerUpdateTransaction } from '../../write/update-transaction.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';

type Row = Record<string, unknown> & { id: string; notes: string | null };
type Reply = { isError?: boolean; content: Array<{ text: string }> };
const set = (field: string, value: unknown, options?: object) => ({ op: 'set', field, value, options });

/** Applying saved rules to rows already in the budget, against the real engine (#301). */
describe.skipIf(skip)('update_transaction with apply_rules', () => {
  let handler: (args: unknown) => Promise<Reply>;
  let checking = '';
  let savings = '';
  let food = '';
  let fun = '';

  const call = async (args: object) => {
    const reply = await handler(args);
    return { text: reply.content[0].text, isError: Boolean(reply.isError) };
  };
  /** Previews, then confirms with the code the preview gave. */
  const apply = async (args: object) => {
    const preview = await call(args);
    const preview_code = /preview_code: "(\w+)"/.exec(preview.text)?.[1];
    expect(preview_code, preview.text).toBeDefined();
    return { preview, preview_code, reply: await call({ ...args, confirm: true, preview_code }) };
  };
  const rows = async () => {
    const query = transactionsQuery('all').select('*').orderBy('id');
    return ((await api.runQuery(query)) as { data: Row[] }).data;
  };
  const row = async (notes: string) => (await rows()).find((r) => String(r.notes).startsWith(notes))!;
  /** Everything a preview could have touched. */
  const budget = async () => ({
    rows: await rows(),
    payees: await api.getPayees(),
    rules: await api.getRules(),
  });
  const add = async (transactions: object[], account = checking) => {
    await api.addTransactions(
      account,
      transactions.map((t) => ({ date: '2026-03-10', amount: -1000, payee_name: 'Shop', cleared: false, ...t })) as never,
      { learnCategories: false, runTransfers: true },
    );
  };
  const rule = async (condition: object | object[], actions: object | object[], more: object = {}) => {
    const conditions = [condition].flat().map((c) => ({ field: 'notes', op: 'is', ...c }));
    const made = await api.createRule({
      stage: null,
      conditionsOp: 'and',
      conditions,
      actions: [actions].flat(),
      ...more,
    } as never);
    return (made as unknown as { id: string }).id;
  };
  const payeeOf = async (account: string) =>
    (await api.getPayees()).find((payee) => payee.transfer_acct === account)!.id;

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
      fun = await api.createCategory({ name: 'Fun', group_id: group } as never);
    });
  }, 60_000);

  afterEach(() => {
    vi.mocked(mocked.updateTransaction).mockClear();
  });

  afterAll(async () => {
    await shutdownTestEngine();
  });

  describe('one rule', () => {
    it('shows what would change and leaves the budget as it was, then applies it', async () => {
      await add([{ notes: 'lunch' }, { notes: 'lunch', category: food }, { notes: 'other' }]);
      const id = await rule({ value: 'lunch' }, [set('category', food), set('cleared', true)]);
      const other = await rule({ value: 'other' }, set('category', fun));
      const before = await budget();
      const args = { apply_rules: id, account: 'Checking' };

      const preview = await call(args);

      expect(preview.isError).toBe(false);
      expect(preview.text).toMatch(/^Nothing was updated yet. This would change 2 transactions:/);
      expect(preview.text).toContain('Transactions: account Checking');
      expect(preview.text).toContain(`Rule: ${id}\n  IF notes is "lunch"\n  THEN set category = Food`);
      expect(preview.text).toMatch(/Checking\s+Shop\s+-10\.00\s+none → Food\s+no → yes/);
      expect(await budget()).toEqual(before);

      const { reply } = await apply(args);
      expect(reply).toMatchObject({ isError: false });
      expect(reply.text).toMatch(/^Updated 2 transactions:/);
      const after = await rows();
      expect(after.map((r) => [r.notes, r.category, r.cleared]).sort()).toEqual([
        ['lunch', food, true],
        ['lunch', food, true],
        ['other', null, false],
      ]);
      expect((await call(args)).text).toMatch(/^Nothing to update/);
      expect(other).not.toBe(id);
    }, 60_000);

    it('finds the payee a payee_name stands for', async () => {
      await add([{ notes: 'a' }]);
      const kiosk = await api.createPayee({ name: 'Kiosk' });
      const id = await rule({ value: 'a' }, set('payee_name', 'kiosk'));
      await apply({ apply_rules: id, account: checking });
      expect((await row('a')).payee).toBe(kiosk);
    }, 60_000);

    it.each<[string, () => object | Promise<object>, RegExp]>([
      ['amount', () => set('amount', -5), /sets amount, and only payee, category, notes and cleared/],
      ['date', () => set('date', '2026-01-01'), /sets date, and only/],
      ['account', () => set('account', savings), /sets account, and only/],
      ['a split', () => ({ op: 'set-split-amount', value: 5, options: { method: 'fixed-amount', splitIndex: 1 } }), /splits transactions/],
      ['deleting', () => ({ op: 'delete-transaction', value: '' }), /deletes transactions/],
      ['a template', () => set('notes', '', { template: '{{payee_name}}' }), /from a template/],
      ['append-notes', () => ({ op: 'append-notes', value: ' x' }), /add it again every time/],
      ['prepend-notes', () => ({ op: 'prepend-notes', value: 'x ' }), /add it again every time/],
      ['an account as payee', async () => set('payee', await payeeOf(savings)), /one of your accounts as the payee/],
      ['a category that is gone', () => set('category', 'Food'), /category that is not in the budget/],
      ['a word for cleared', () => set('cleared', 'false'), /not true or false/],
    ])('refuses one that sets %s', async (_name, action, why) => {
      await add([{ notes: 'a' }]);
      const id = await rule({ value: 'a' }, [set('category', food), await action()]);
      const before = await budget();

      const reply = await call({ apply_rules: id, account: 'Checking', confirm: true });

      expect(reply.isError).toBe(true);
      expect(reply.text).toMatch(why);
      expect(await budget()).toEqual(before);
    }, 60_000);

    it('refuses the rule of a schedule, an unknown one and a condition it cannot check', async () => {
      await api.createSchedule({
        name: 'Rent', posts_transaction: false, payee: await api.createPayee({ name: 'Owner' }),
        account: checking, amount: -1000, amountOp: 'is', date: '2027-01-01',
      } as never);
      const scheduled = (await api.getRules())[0].id;
      const odd = await rule({ field: 'account', op: 'onBudget', value: '' }, set('category', food));

      const ask = async (apply_rules: string) => (await call({ apply_rules, account: 'Checking' })).text;
      expect(await ask(scheduled)).toMatch(/belongs to a schedule/);
      expect(await ask('nope')).toMatch(/no rule with id nope/);
      expect(await ask(odd)).toMatch(/account onBudget.*apply_rules: "all"/);
    }, 60_000);
  });

  describe('all', () => {
    it('lets each rule see what the ones before it did', async () => {
      await add([{ notes: 'lunch' }]);
      await rule({ value: 'lunch' }, set('category', food), { stage: 'pre' });
      await rule({ field: 'category', value: food }, set('notes', 'eaten'));
      const before = await budget();

      const { reply } = await apply({ apply_rules: 'all', start_date: '2026-03-01' });

      expect(reply.isError).toBe(false);
      expect(await rows()).toEqual([{ ...before.rows[0], category: food, notes: 'eaten' }]);
      expect((await api.getPayees())).toEqual(before.payees);
      expect((await api.getRules())).toEqual(before.rules);
    }, 60_000);

    it('leaves alone, whole and with the reason, what it does not apply', async () => {
      const cases: Array<[string, object | object[], RegExp]> = [
        ['amount', set('amount', -5), /change its amount/],
        ['date', set('date', '2026-01-01'), /change its date/],
        ['account', set('account', savings), /move it to another account/],
        ['delete', { op: 'delete-transaction', value: '' }, /delete it/],
        ['split', { op: 'set-split-amount', value: null, options: { method: 'remainder', splitIndex: 1 } }, /split it/],
        ['append', { op: 'append-notes', value: ' more' }, /add text to its notes/],
        ['prepend', { op: 'prepend-notes', value: 'more ' }, /add text to its notes/],
        ['template', set('notes', '', { template: '{{notes}}!' }), /change it again every time/],
        ['transfer', set('payee', await payeeOf(savings)), /one of your accounts as the payee/],
        ['gone', set('category', 'Food'), /category that is not in the budget/],
      ];
      await add([...cases.map(([notes]) => ({ notes })), { notes: 'plain' }]);
      for (const [notes, action] of cases) {
        // `contains`, so that the rule still matches what a template made of the notes.
        await rule({ op: 'contains', value: notes }, [set('cleared', true), action].flat());
      }
      await rule({ value: 'plain' }, set('cleared', true));
      const before = await budget();
      const args = { apply_rules: 'all', account: 'Checking' };

      const preview = await call(args);

      expect(await budget()).toEqual(before);
      expect(preview.text).toMatch(/would change 1 transaction:/);
      const lines = preview.text.split('\n');
      for (const [notes, , why] of cases) {
        const { id } = before.rows.find((r) => r.notes === notes)!;
        const at = lines.lastIndexOf(`    ${id}`);
        const reason = lines.slice(0, at).reverse().find((line) => /^ {2}\d/.test(line));
        expect(at, notes).toBeGreaterThan(-1);
        expect(reason, notes).toMatch(why);
      }

      await apply(args);
      expect(await rows()).toEqual(
        before.rows.map((r) => (r.notes === 'plain' ? { ...r, cleared: true } : r)),
      );
      expect(await api.getPayees()).toEqual(before.payees);
    }, 60_000);

    it('changes nothing the second time', async () => {
      await add([{ notes: 'a' }, { notes: 'b' }, { notes: 'c' }]);
      await rule({ value: 'a' }, set('category', food));
      await rule({ value: 'b' }, { op: 'append-notes', value: '!' });
      await rule({ field: 'category', value: null }, set('cleared', true), { stage: 'pre' });
      await rule({ value: 'c' }, set('category', fun), { stage: 'post' });
      const args = { apply_rules: 'all', account: 'Checking' };
      await apply(args);
      const before = await budget();

      const again = await call(args);

      expect(again.text).toMatch(/^Nothing to update/);
      expect(again.text).toMatch(/1 transaction: a rule would add text to its notes/);
      expect(await budget()).toEqual(before);
    }, 60_000);

    it('calculates nothing while a rule would create a payee, and names every one', async () => {
      await add([{ notes: 'a' }, { notes: 'b' }]);
      await api.createPayee({ name: 'Kiosk' });
      const first = await rule({ value: 'a' }, set('payee_name', 'Brand new'));
      const second = await rule({ value: 'nothing here' }, set('payee_name', 'x', { template: '{{notes}}' }));
      const account = await rule({ value: 'b' }, set('payee_name', 'Savings'));
      const fine = await rule({ value: 'b' }, set('payee_name', 'KIOSK'));
      const before = await budget();

      const reply = await call({ apply_rules: 'all', account: 'Checking' });

      expect(reply.isError).toBe(true);
      expect(reply.text).toContain(`${first} sets payee_name to "Brand new"`);
      expect(reply.text).toContain(`${second} takes payee_name from a template`);
      expect(reply.text).toContain(`${account} sets payee_name to "Savings"`);
      expect(reply.text).not.toContain(fine);
      expect(reply.text).toMatch(/on its own, by passing its id/);
      expect((await call({ apply_rules: first, account: 'Checking' })).text).toContain('"Brand new"');
      expect(await budget()).toEqual(before);

      // The other half: these names are the ones Actual does create.
      const query = (await row('a'))!;
      await testInternal().send('rules-run' as never, { transaction: query } as never);
      expect(await api.getPayees()).toHaveLength(before.payees.length + 1);
    }, 60_000);

    it('checks the payees again on confirm', async () => {
      await add([{ notes: 'a' }]);
      const kiosk = await api.createPayee({ name: 'Kiosk' });
      await rule({ value: 'a' }, set('payee_name', 'Kiosk'));
      const args = { apply_rules: 'all', account: 'Checking' };
      const preview = await call(args);
      const preview_code = /preview_code: "(\w+)"/.exec(preview.text)![1];
      await api.deletePayee(kiosk);
      const before = await budget();

      const reply = await call({ ...args, confirm: true, preview_code });

      expect(reply.isError).toBe(true);
      expect(reply.text).toContain('"Kiosk"');
      expect(await budget()).toEqual(before);
    }, 60_000);

    it('does not link a transaction to a schedule', async () => {
      await add([{ notes: 'rent', amount: -7000 }]);
      const before = await row('rent');
      await api.createSchedule({
        name: 'Rent', posts_transaction: false, payee: before.payee, account: checking,
        amount: -7000, amountOp: 'is', date: '2026-03-10',
      } as never);
      await rule({ value: 'rent' }, set('category', food));

      const reply = await call({ apply_rules: 'all', account: 'Checking' });

      expect(reply.text).toMatch(/^Nothing to update/);
      expect(reply.text).toMatch(/1 transaction: a rule would link it to a schedule/);
    }, 60_000);
  });

  it.each(['all', 'one'])('never touches splits, transfers or reconciled rows (%s)', async (mode) => {
    await add([
      { notes: 'x', subtransactions: [{ amount: -400, notes: 'x' }, { amount: -600, notes: 'x' }] },
      { notes: 'x', payee_name: undefined, payee: await payeeOf(savings) },
      { notes: 'x', cleared: true, reconciled: true },
      { notes: 'x' },
    ]);
    await api.addTransactions(
      checking,
      [{ date: '2026-03-10', amount: -5, notes: 'x', payee: await payeeOf(savings) }] as never,
      { runTransfers: false },
    );
    const id = await rule({ value: 'x' }, set('category', food));
    const before = await rows();

    const { preview } = await apply({
      apply_rules: mode === 'all' ? 'all' : id,
      start_date: '2026-03-01',
      end_date: '2026-03-31',
    });

    expect(preview.text).toContain('from 2026-03-01 to 2026-03-31');
    expect(preview.text).toMatch(/would change 1 transaction:/);
    expect(preview.text).toMatch(/3 transactions: part of a split/);
    expect(preview.text).toMatch(/2 transactions: a transfer/);
    expect(preview.text).toMatch(/1 transaction: reconciled/);
    expect(preview.text).toMatch(/1 transaction: has one of your accounts as its payee/);
    const changed = (await rows()).filter(
      (r) => JSON.stringify(r) !== JSON.stringify(before.find((b) => b.id === r.id)),
    );
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ category: food, is_child: false, reconciled: false });
  }, 60_000);

  it.each(['all', 'one'])('leaves alone a transaction already linked to a schedule (%s)', async (mode) => {
    // An amount and a date that the rule of the schedule does not match, so
    // that nothing but the link says the row belongs to it.
    await add([{ notes: 'x' }, { notes: 'x', amount: -20 }]);
    const [linked, free] = (await rows()).sort((a, b) => Number(a.amount) - Number(b.amount));
    const schedule = await api.createSchedule({
      name: 'Rent', posts_transaction: false, payee: linked.payee, account: checking,
      amount: -9999, amountOp: 'is', date: '2027-01-01',
    } as never);
    await api.updateTransaction(linked.id, { schedule } as never);
    const id = await rule({ value: 'x' }, set('category', food));

    const { preview } = await apply({ apply_rules: mode === 'all' ? 'all' : id, account: 'Checking' });

    expect(preview.text).toMatch(/would change 1 transaction:/);
    expect(preview.text).toContain(`1 transaction: belongs to a schedule.\n    ${linked.id}`);
    const after = await rows();
    expect(after.find((r) => r.id === linked.id)).toMatchObject({ schedule, category: null });
    expect(after.find((r) => r.id === free.id)!.category).toBe(food);
  }, 60_000);

  it('says how many values would be replaced', async () => {
    await add([{ notes: 'x', category: fun }, { notes: 'x', category: fun }, { notes: 'x' }]);
    const id = await rule({ value: 'x' }, [set('category', food), set('cleared', true)]);
    const { text } = await call({ apply_rules: id, account: 'Checking' });
    expect(text).toContain('2 of them already have a category, which would be replaced.');
    expect(text).not.toMatch(/already (has|have) (a payee|notes)/);

    const both = await rule({ value: 'x' }, [set('payee_name', ''), set('notes', 'y')]);
    const other = await call({ apply_rules: both, account: 'Checking' });
    expect(other.text).toContain('3 of them already have a payee, which would be replaced.');
    expect(other.text).toContain('3 of them already have notes, which would be replaced.');
    expect(other.text).not.toMatch(/a category, which/);
  }, 60_000);

  describe('confirming', () => {
    it.each(['all', 'one'])('does not replace what was changed by hand since the preview (%s)', async (mode) => {
      await add([{ notes: 'a' }]);
      const [{ id }] = await rows();
      const made = await rule({ value: 'a' }, set('category', food));
      const args = { apply_rules: mode === 'all' ? 'all' : made, account: 'Checking' };
      const other = await api.createPayee({ name: 'Kiosk' });
      let text = (await call(args)).text;

      // Each one is something the preview had shown differently.
      for (const change of [{ category: fun }, { payee: other }, { amount: -7 }, { date: '2026-03-11' }]) {
        const preview_code = /preview_code: "(\w+)"/.exec(text)![1];
        await api.updateTransaction(id, change as never);
        const before = await rows();
        vi.mocked(mocked.updateTransaction).mockClear();

        const reply = await call({ ...args, confirm: true, preview_code });

        expect(reply.isError, JSON.stringify(change)).toBe(true);
        expect(await rows()).toEqual(before);
        text = reply.text;
      }
      expect(text).toContain('1 of them already has a category, which would be replaced.');
    }, 60_000);

    it('writes nothing without the code, or when what would change is no longer the same', async () => {
      await add([{ notes: 'a' }]);
      const id = await rule({ value: 'a' }, set('category', food));
      const args = { apply_rules: id, account: 'Checking' };
      const first = /preview_code: "(\w+)"/.exec((await call(args)).text)![1];

      const bare = await call({ ...args, confirm: true });
      expect(bare).toMatchObject({ isError: true });
      expect(bare.text).toContain(`confirm needs the preview_code`);

      // Adding runs the rules, so the new row is put back to what the rule changes.
      await add([{ notes: 'a' }]);
      for (const { id: added } of await rows()) await api.updateTransaction(added, { category: null } as never);
      vi.mocked(mocked.updateTransaction).mockClear();
      const more = await call({ ...args, confirm: true, preview_code: first });
      expect(more.isError).toBe(true);
      expect(more.text).toMatch(/not what that preview_code was for. This would change 2 transactions/);

      const second = /preview_code: "(\w+)"/.exec(more.text)![1];
      const saved = (await api.getRules()).find((r) => r.id === id)!;
      await api.updateRule({ ...saved, actions: [set('category', fun)] } as never);
      const other = await call({ ...args, confirm: true, preview_code: second });
      expect(other.isError).toBe(true);
      expect(mocked.updateTransaction).not.toHaveBeenCalled();
      expect((await rows()).map((r) => r.category)).toEqual([null, null]);

      const third = /preview_code: "(\w+)"/.exec(other.text)![1];
      expect((await call({ ...args, confirm: true, preview_code: third })).isError).toBe(false);
      expect((await rows()).map((r) => r.category)).toEqual([fun, fun]);
    }, 60_000);

    it('says which ones were updated when it fails half way', async () => {
      await add([{ notes: 'a' }, { notes: 'a' }]);
      const id = await rule({ value: 'a' }, set('category', food));
      const args = { apply_rules: id, account: 'Checking' };
      const preview_code = /preview_code: "(\w+)"/.exec((await call(args)).text)![1];
      const real = vi.mocked(mocked.updateTransaction).getMockImplementation()!;
      vi.mocked(mocked.updateTransaction)
        .mockImplementationOnce(real)
        .mockRejectedValueOnce(new Error('disk full'));

      const reply = await call({ ...args, confirm: true, preview_code });

      expect(reply.isError).toBe(true);
      expect(reply.text).toMatch(/^Only 1 of 2 were updated. The error was: .*disk full/);
      expect(reply.text).toContain('Call again without confirm');
    }, 60_000);
  });

  it('takes 100 changes and not 101, and does not count the rest', async () => {
    await add([...Array.from({ length: 101 }, () => ({ notes: 'a' })), ...Array.from({ length: 50 }, () => ({ notes: 'b' }))]);
    const id = await rule({ value: 'a' }, set('category', food));
    const args = { apply_rules: id, account: 'Checking' };

    const over = await call(args);
    expect(over.isError).toBe(true);
    expect(over.text).toMatch(/More than 100 transactions would change.*Nothing was updated/);

    await api.deleteTransaction((await row('a')).id);
    expect((await apply(args)).reply.text).toMatch(/^Updated 100 transactions/);
  }, 60_000);

  it('takes a list of ids, and refuses arguments that do not go together', async () => {
    await add([{ notes: 'a' }, { notes: 'a' }]);
    const apply_rules = await rule({ value: 'a' }, set('category', food));
    const [first] = await rows();
    await apply({ apply_rules, transaction_ids: [first.id] });
    expect((await rows()).map((r) => r.category)).toEqual([food, null]);

    const refusals: Array<[object, RegExp]> = [
      [{ apply_rules }, /Choose the transactions with/],
      [{ apply_rules, transaction_ids: [first.id], account: 'Checking' }, /not both/],
      [{ apply_rules, transaction_ids: ['nope'] }, /Not in this budget:\n {2}nope/],
      [{ apply_rules, account: 'Checking', end_date: '2026-03-01' }, /end_date needs a start_date/],
      [{ apply_rules, start_date: '2026-03-02', end_date: '2026-03-01' }, /is before start_date/],
      [{ apply_rules, account: 'Checking', category: 'Fun' }, /does not go with category/],
      [{ apply_rules, transaction_id: first.id }, /does not go with transaction_id/],
      [{ transaction_id: first.id, notes: 'x', account: 'Checking' }, /only go with apply_rules/],
    ];
    const before = await budget();
    for (const [args, why] of refusals) {
      const reply = await call({ ...args, confirm: true });
      expect(reply.isError).toBe(true);
      expect(reply.text).toMatch(why);
    }
    expect(await budget()).toEqual(before);
  }, 60_000);
});
