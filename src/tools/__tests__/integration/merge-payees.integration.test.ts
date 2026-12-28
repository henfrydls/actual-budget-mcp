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
import { registerDeletePayee } from '../../write/delete-payee.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';
const DATE = '2026-06-01';
type Reply = { isError?: boolean; content: Array<{ text: string }> };

/** Merging a payee into another, against the engine (#149). */
describe.skipIf(skip)('delete_payee with merge_into', () => {
  let handler: (args: unknown) => Promise<Reply>;
  let checking = '';
  let savings = '';
  let old = '';
  let keep = '';
  let food = '';
  let fun = '';

  const call = async (args: object) => {
    const reply = await handler(args);
    return { text: reply.content[0].text, isError: Boolean(reply.isError) };
  };
  const send = (order: string, args: object) =>
    testInternal().send(order as never, args as never) as Promise<unknown>;
  const everything = async () => [
    await api.getPayees(),
    await api.getRules(),
    await api.getSchedules(),
    await api.getTransactions(checking, DATE, DATE),
  ];
  const preview = async (args: object = {}) => {
    const before = await everything();
    const reply = await call({ payee: 'Old', merge_into: 'Keep', ...args });
    expect(reply.isError, reply.text).toBe(false);
    expect(await everything()).toEqual(before);
    return reply.text;
  };
  const merge = async () => {
    const args = { payee: 'Old', merge_into: 'Keep', confirm: true, confirm_name: 'Old' };
    const reply = await call(args);
    expect(reply.isError, reply.text).toBe(false);
    return reply.text;
  };
  const add = (account: string, row: object) =>
    api.addTransactions(account, [{ date: DATE, amount: -100, ...row }] as never);
  const rule = (conditions: object[], actions: object[]) =>
    api.createRule({ stage: null, conditionsOp: 'and', conditions, actions } as never);
  const set = (field: string, value: unknown) => ({ op: 'set', field, value });
  const is = (payee: string) => ({ field: 'payee', op: 'is', value: payee });

  beforeAll(async () => {
    await initTestEngine();
    registerDeletePayee({ tool: (...args: unknown[]) => (handler = args.at(-1) as never) } as never);
  });

  beforeEach(async () => {
    await createFreshBudget(async () => {
      checking = await api.createAccount({ name: 'Checking' } as never, 0);
      savings = await api.createAccount({ name: 'Savings' } as never, 0);
      old = await api.createPayee({ name: 'Old' } as never);
      keep = await api.createPayee({ name: 'Keep' } as never);
      const group = await api.createCategoryGroup({ name: 'Home' } as never);
      food = await api.createCategory({ name: 'Food', group_id: group } as never);
      fun = await api.createCategory({ name: 'Fun', group_id: group } as never);
    });
  });

  afterAll(async () => {
    await shutdownTestEngine();
  });

  it('says which goes and which stays, and what moves, before doing it', async () => {
    await add(checking, { payee: old });
    await add(checking, { payee: old, subtransactions: [{ amount: -40 }, { amount: -60 }] });
    const parts = [{ amount: -40, payee: keep }, { amount: -60, payee: keep }];
    await add(checking, { payee: old, subtransactions: parts });
    await add(savings, { payee: old, amount: 0 });
    await api.closeAccount(savings, checking);
    await rule([is(old)], [set('category', food)]);
    await rule([{ field: 'notes', op: 'is', value: 'x' }], [set('payee', old)]);
    await rule([{ field: 'payee', op: 'oneOf', value: [old, keep] }], [set('notes', 'y')]);
    await send('schedule/create', {
      schedule: { name: 'Rent' },
      conditions: [is(old), { field: 'date', op: 'is', value: '2032-01-05' }],
    });

    await send('schedule/create', {
      schedule: { name: 'Gym' },
      conditions: [is(keep), { field: 'date', op: 'is', value: '2032-01-05' }],
    });

    const text = await preview();
    expect(text).toMatch(/^Merge payee "Old" into "Keep"\. Nothing was changed yet\./);
    expect(text).toContain('"Old" goes away and "Keep" stays. This cannot be undone.');
    expect(text).toContain('Transactions that move: 4. "Keep" already has 1.');
    expect(text).toContain('Rules that change to "Keep": 3');
    expect(text).toContain('IF payee is Old THEN set category = Food');
    expect(text).toMatch(/Schedules that change to "Keep": 1\n +Rent/);
    expect(text).not.toMatch(/different values|go by the name|stop finding|leave out/);
    expect(text).toContain('To really merge them, call again with:\n  confirm: true, confirm_name: "Old"');

    const done = await merge();
    expect(done).toContain('Payee "Old" merged into "Keep", which now has 4 transactions.');
    expect(done).toMatch(/If an import brings "Old" again.*imported_payee.*create_rule/);
    expect((await api.getPayees()).some((p) => p.id === old)).toBe(false);
    const rows = await api.getTransactions(checking, DATE, DATE);
    expect(rows.every((r) => r.payee === keep)).toBe(true);
    expect((await api.getSchedules()).map((s) => s.payee)).toEqual([keep, keep]);
    expect(JSON.stringify(await api.getRules())).not.toContain(old);
  });

  it('needs the name of the one that goes', async () => {
    const args = { payee: 'Old', merge_into: 'Keep', confirm: true };
    expect((await call(args)).text).toMatch(/Nothing was changed yet/);
    const wrong = await call({ ...args, confirm_name: 'Keep' });
    expect(wrong.isError).toBe(true);
    expect(wrong.text).toMatch(/does not match "Old"/);
    expect((await api.getPayees()).some((p) => p.id === old)).toBe(true);
  });

  it('refuses what the engine would get wrong, before asking it', async () => {
    const own = (await api.getPayees()).find((p) => p.transfer_acct === savings)!.id;
    await api.createPayee({ name: 'Twin' } as never);
    await api.createPayee({ name: 'twin' } as never);
    const none = '3f0f4c1e-0000-4000-8000-000000000000';
    const spy = vi.spyOn(await import('@actual-app/api'), 'mergePayees');
    const before = await everything();
    try {
      for (const [payee, merge_into, why] of [
        ['Old', 'old', /are both "Old"/],
        ['Old', old, /are both "Old"/],
        ['Old', none, /No payee with the id/],
        [none, 'Keep', /No payee with the id/],
        ['Old', 'Kee', /whole name/],
        ['Ol', 'Keep', /whole name/],
        ['Old', ' ', /merge_into cannot be blank/],
        [' ', 'Keep', /payee cannot be blank/],
        ['Old', 'Twin', /Ambiguous payee/],
        ['Old', 'Savings', /stands for your account/],
        ['Savings', 'Keep', /stands for your account/],
        ['Old', own, /stands for your account/],
        [own, 'Keep', /stands for your account/],
      ] as const) {
        for (const confirm of [{}, { confirm: true, confirm_name: 'Old' }]) {
          const reply = await call({ payee, merge_into, ...confirm });
          expect(reply.isError, `${payee} into ${merge_into}`).toBe(true);
          expect(reply.text).toMatch(why);
          expect(reply.text).toMatch(/Nothing was changed/);
        }
      }
      expect(spy).not.toHaveBeenCalled();
      expect(await everything()).toEqual(before);
    } finally {
      spy.mockRestore();
    }

    // Why the same one twice is refused: the engine deletes it.
    await api.mergePayees(old, [old]);
    expect((await api.getPayees()).some((p) => p.id === old)).toBe(false);
    // An account's payee it leaves alone, without an error.
    await api.mergePayees(keep, [own]);
    await api.mergePayees(own, [keep]);
    expect((await api.getPayees()).filter((p) => p.id === own || p.id === keep)).toHaveLength(2);
  });

  it('takes an ordinary payee that shares the name of an account', async () => {
    const twin = await api.createPayee({ name: 'Savings' } as never);
    const text = await preview({ merge_into: 'Savings' });
    expect(text).toContain('into "Savings"');
    await call({ payee: 'Old', merge_into: 'Savings', confirm: true, confirm_name: 'Old' });
    await add(checking, { payee: twin });
    expect((await api.getPayees()).map((p) => p.id)).toContain(twin);
    expect((await api.getPayees()).map((p) => p.id)).not.toContain(old);
  });

  it('names the rules that start to disagree', async () => {
    await rule([is(old)], [set('category', food)]);
    await rule([{ field: 'payee', op: 'oneOf', value: [keep] }], [set('category', fun)]);
    expect(await preview()).toMatch(
      /set different values:\n.*(category = Food \/ .*category = Fun|category = Fun \/ .*category = Food)/,
    );
  });

  it('sees the same conditions in another order', async () => {
    const note = { field: 'notes', op: 'is', value: 'x' };
    await rule([is(old), note], [set('category', food)]);
    await rule([note, is(keep)], [set('category', fun)]);
    expect(await preview()).toContain('set different values');
  });

  it('sees the same payees in another order, and other stages', async () => {
    const third = await api.createPayee({ name: 'Third' } as never);
    await rule([{ field: 'payee', op: 'oneOf', value: [old, third] }], [set('category', food)]);
    await rule([{ field: 'payee', op: 'oneOf', value: [third, keep] }], [set('category', fun)]);
    expect(await preview()).toContain('set different values');
  });

  it('counts rules of different stages, where the last one wins', async () => {
    await rule([is(keep)], [set('category', fun)]);
    await api.createRule({
      stage: 'pre', conditionsOp: 'or', conditions: [is(old)], actions: [set('category', food)],
    } as never);
    expect(await preview()).toContain('set different values');
    await merge();
    await api.importTransactions(checking, [
      { account: checking, date: '2026-07-01', amount: -5, payee: keep },
    ] as never);
    const [row] = await api.getTransactions(checking, '2026-07-01', '2026-07-01');
    expect(row.category).toBe(fun);
  });

  it('looks at how a value is set, and in which part of a split', async () => {
    const how = (options: object) => ({ op: 'set', field: 'notes', value: 'n', options });
    await rule([is(old)], [how({ splitIndex: 1 })]);
    await rule([is(keep)], [how({ splitIndex: 2, template: '{{amount}}' })]);
    expect(await preview()).not.toContain('set different values');
    await rule([is(keep)], [how({ splitIndex: 1, template: '{{amount}}' })]);
    expect(await preview()).toContain('set different values');
  });

  it('does not mix money in with money out', async () => {
    const amount = (options: object) => ({ field: 'amount', op: 'gt', value: 5, options });
    await rule([is(old), amount({ inflow: true })], [set('category', food)]);
    await rule([is(keep), amount({ outflow: true })], [set('category', fun)]);
    expect(await preview()).not.toContain('set different values');
  });

  it('warns of an import when only an account has the name', async () => {
    await api.createPayee({ name: 'Savings' } as never);
    const done = await call({
      payee: 'Savings', merge_into: 'Keep', confirm: true, confirm_name: 'Savings',
    });
    expect(done.text).toContain('If an import brings "Savings" again');
    const count = (await api.getPayees()).length;
    await api.importTransactions(checking, [
      { account: checking, date: '2026-07-01', amount: -5, payee_name: 'Savings' },
    ] as never);
    expect(await api.getPayees()).toHaveLength(count + 1);
  });

  it('does not mix rules that need all their conditions with rules that need one', async () => {
    const note = { field: 'notes', op: 'is', value: 'x' };
    await rule([is(old), note], [set('category', food)]);
    await api.createRule({
      stage: null, conditionsOp: 'or', conditions: [is(keep), note], actions: [set('category', fun)],
    } as never);
    expect(await preview()).not.toContain('set different values');
  });

  it('does not call it a disagreement when they do the same, or did it before', async () => {
    await rule([is(old)], [set('category', food)]);
    await rule([is(keep)], [set('category', food)]);
    await rule([is(keep)], [set('notes', 'z')]);
    await rule([{ field: 'notes', op: 'is', value: 'w' }, is(old)], [set('payee', old)]);
    await rule([is(keep), { field: 'notes', op: 'is', value: 'w' }], [set('payee', keep)]);
    await rule([{ field: 'notes', op: 'is', value: 'x' }], [set('category', food)]);
    await rule([{ field: 'notes', op: 'is', value: 'x' }], [set('category', fun)]);
    expect(await preview()).not.toMatch(/different values/);
  });

  it('names the rules that go by the name', async () => {
    const byName = (op: string, value: unknown) => ({ field: 'payee_name', op, value });
    await rule([byName('is', 'old')], [set('notes', 'first')]);
    await rule([byName('doesNotContain', 'kee')], [set('notes', 'second')]);
    await rule([byName('contains', 'zz')], [set('notes', 'third')]);
    await rule([byName('doesNotContain', 'zz')], [set('notes', 'fourth')]);
    await rule([{ field: 'notes', op: 'is', value: 'x' }], [set('payee_name', 'Old')]);
    const text = await preview();
    expect(text).toContain('These rules go by the name');
    expect(text).toContain('"first"');
    expect(text).toContain('"second"');
    expect(text).toContain('payee_name = "Old"');
    expect(text).not.toMatch(/"(third|fourth)"/);
  });

  it('names what was saved with the payee, wherever it was saved', async () => {
    const conditions = [is(old)];
    await send('filter-create', { state: { name: 'F1', conditions, conditionsOp: 'and' }, filters: [] });
    await send('filter-create', {
      state: { name: 'F2', conditions: [is(keep)], conditionsOp: 'and' }, filters: [],
    });
    await send('report/create', { name: 'R1', conditions, conditionsOp: 'and' });
    const pages = (await api.runQuery(api.q('dashboard_pages').select('id') as never)) as {
      data: Array<{ id: string }>;
    };
    await send('dashboard-add-widget', {
      type: 'spending-card', width: 4, height: 2, meta: { name: 'W1', conditions },
      dashboard_page_id: pages.data[0].id,
    });
    await send('dashboard-add-widget', {
      type: 'formula-card', width: 4, height: 2,
      meta: { queriesMeta: { all: {}, one: { conditions, conditionsOp: 'and' } } },
      dashboard_page_id: pages.data[0].id,
    });
    const text = await preview();
    expect(text).toMatch(
      /stop finding the transactions that were of "Old":\n +filter "F1"\n +report "R1"\n +dashboard widget "W1"\n +dashboard widget "formula-card"/,
    );
    expect(text).not.toContain('F2');

    await merge();
    for (const table of ['transaction_filters', 'custom_reports', 'dashboard']) {
      const saved = await api.runQuery(api.q(table).select('*') as never);
      expect(JSON.stringify(saved), table).toContain(old);
    }
    await add(checking, { payee: keep });
    const found = (await api.runQuery(
      api.q('transactions').filter({ payee: old }).select('id') as never,
    )) as { data: unknown[] };
    expect(found.data).toEqual([]);
  });

  it('says of each saved filter what the engine does with it', async () => {
    const other = await api.createPayee({ name: 'Other' } as never);
    const on = (op: string, value: unknown) => ({ field: 'payee', op, value });
    const saved: Array<[string, object[]]> = [
      ...[
        on('is', old), on('isNot', old), on('is', keep), on('isNot', keep),
        on('oneOf', [old, keep]), on('oneOf', [old, other]), on('oneOf', [other]),
        on('notOneOf', [old]), on('notOneOf', [old, keep]), on('notOneOf', [keep, other]),
        on('contains', 'OLD'), on('contains', 'ó'), on('contains', 'e'),
        on('doesNotContain', 'old'), on('doesNotContain', 'zz'),
        on('matches', 'Old'), on('matches', 'old'), on('matches', '^.'),
        { field: 'notes', op: 'contains', value: 'n' },
      ].map((c): [string, object[]] => ['and', [c]]),
      ['or', [is(old), is(keep)]],
      ['or', [is(old), is(other)]],
      ['and', [is(old), { field: 'notes', op: 'contains', value: 'n' }]],
      ['and', [on('isNot', old), on('isNot', other)]],
    ];
    for (const [i, [conditionsOp, conditions]] of saved.entries()) {
      await send('filter-create', { state: { name: `F${i}.`, conditions, conditionsOp }, filters: [] });
    }
    for (const payee of [old, keep, other]) await add(checking, { payee, notes: `n${payee}` });
    const found = async () => {
      const each: boolean[] = [];
      for (const [op, conditions] of saved) {
        const { filters } = (await send('make-filters-from-conditions', { conditions })) as {
          filters: object[];
        };
        const { data } = (await api.runQuery(
          api.q('transactions').filter({ [`$${op}`]: filters }).select('notes') as never,
        )) as { data: Array<{ notes: string }> };
        each.push(data.some((row) => row.notes === `n${old}`));
      }
      return each;
    };

    const before = await found();
    // More than the ten that a preview lists, so it is read in two halves.
    const all = (await api.runQuery(api.q('transaction_filters').select(['id', 'name']) as never)) as {
      data: Array<{ id: string; name: string }>;
    };
    const text = await preview();
    const [, stop = '', start = ''] =
      /stop finding([\s\S]*?)These leave out([\s\S]*?)To really/.exec(text) ?? [];
    await merge();
    const after = await found();
    expect(all.data).toHaveLength(saved.length);
    for (const [i, [op, conditions]] of saved.entries()) {
      const what = `${op} ${JSON.stringify(conditions)}`;
      expect(stop.includes(`"F${i}."`), what).toBe(before[i] && !after[i]);
      expect(start.includes(`"F${i}."`), what).toBe(
        !before[i] && after[i] && /"op":"(isNot|notOneOf|doesNotContain)"/.test(what),
      );
    }
    expect(before).not.toEqual(after);
  });

  it('names the saved searches it cannot check, and merges all the same', async () => {
    const saved = { broken: ['matches', '('], empty: ['oneOf', null], odd: ['near', old], fine: ['is', old] };
    for (const [name, [op, value]] of Object.entries(saved)) {
      const conditions = [{ field: 'payee', op, value }];
      await send('filter-create', { state: { name, conditions, conditionsOp: 'and' }, filters: [] });
    }
    const text = await preview();
    expect(text).toMatch(/that were of "Old":\n +filter "fine"\n +These could not/);
    const [, unchecked] = /These could not be checked.*:\n([\s\S]*?)\n\n/.exec(text)!;
    expect(unchecked.split('\n').map((line) => line.trim()).sort()).toEqual([
      'filter "broken"',
      'filter "empty"',
      'filter "odd"',
    ]);
    expect(await merge()).toContain('merged into "Keep"');
    expect((await api.getPayees()).some((p) => p.id === old)).toBe(false);
  });

  it.each([
    ['transaction_filters', 'filter'],
    ['custom_reports', 'report'],
    ['dashboard', 'dashboard widget'],
  ])('merges when %s cannot be read, and says so', async (table, kind) => {
    const engine = await import('@actual-app/api');
    const real = engine.runQuery;
    const spy = vi.spyOn(engine, 'runQuery').mockImplementation((async (query: never) => {
      if (JSON.stringify(query).includes(`"${table}"`)) throw new Error('locked');
      return await real(query);
    }) as never);
    try {
      const text = await preview();
      expect(text).toMatch(new RegExp(`These could not be checked.*:\\n +all the ${kind}s\\n\\n`));
      await merge();
    } finally {
      spy.mockRestore();
    }
    expect((await api.getPayees()).some((p) => p.id === old)).toBe(false);
  });

  it('tells two payees of one name apart, and does not warn of an import', async () => {
    const caps = await api.createPayee({ name: 'OLD' } as never);
    await rule([{ field: 'notes', op: 'is', value: 'x' }], [set('payee_name', 'Old')]);
    const args = { payee: old, merge_into: caps };
    const text = await preview(args);
    expect(text).toContain(`Merge payee "Old" (${old}) into "OLD" (${caps}).`);
    expect(text).toContain(`"Old" (${old}) goes away and "OLD" (${caps}) stays.`);
    expect(text).not.toContain('go by the name');
    const done = await call({ ...args, confirm: true, confirm_name: 'Old' });
    expect(done.text).toContain(`"Old" (${old}) merged into "OLD" (${caps})`);
    expect(done.text).not.toContain('import');

    const count = (await api.getPayees()).length;
    await api.importTransactions(checking, [
      { account: checking, date: '2026-07-01', amount: -5, payee_name: 'Old' },
    ] as never);
    expect(await api.getPayees()).toHaveLength(count);
    expect((await api.getTransactions(checking, '2026-07-01', '2026-07-01'))[0].payee).toBe(caps);
  });

  it('lists ten rules and says how many more there are', async () => {
    for (let i = 0; i < 12; i++) {
      await rule([is(old), { field: 'notes', op: 'is', value: `n${i}` }], [set('category', food)]);
    }
    const text = await preview();
    expect(text).toContain('Rules that change to "Keep": 12');
    expect(text.match(/IF payee is Old/g)).toHaveLength(10);
    expect(text).toContain('and 2 more');
  });

  it('is right about imports: the name comes back, unless a rule catches it', async () => {
    await merge();
    const bring = () =>
      api.importTransactions(checking, [
        { account: checking, date: '2026-07-01', amount: -5, payee_name: 'Old' },
      ] as never);
    const there = async () => (await api.getPayees()).filter((p) => p.name === 'Old');
    await bring();
    const [back] = await there();
    expect(back).toBeDefined();
    await call({ payee: back.id, merge_into: keep, confirm: true, confirm_name: 'Old' });
    await rule([{ field: 'imported_payee', op: 'is', value: 'Old' }], [set('payee', keep)]);
    await api.importTransactions(checking, [
      { account: checking, date: '2026-08-01', amount: -6, payee_name: 'Old' },
    ] as never);
    expect(await there()).toEqual([]);
  });

  it('does not claim a merge it cannot see', async () => {
    const engine = await import('@actual-app/api');
    const args = { payee: 'Old', merge_into: 'Keep', confirm: true, confirm_name: 'Old' };
    const spy = vi.spyOn(engine, 'mergePayees').mockResolvedValue(undefined as never);
    try {
      const reply = await call(args);
      expect(reply.isError).toBe(true);
      expect(reply.text).toMatch(/still in the budget/);
    } finally {
      spy.mockRestore();
    }
    const payees = await api.getPayees();
    const reads = vi.spyOn(engine, 'getPayees');
    const real = vi.spyOn(engine, 'mergePayees').mockImplementation(async () => {
      reads.mockRejectedValue(new Error('locked'));
    });
    try {
      reads.mockResolvedValue(payees);
      const reply = await call(args);
      expect(reply.isError).toBe(false);
      expect(reply.text).toMatch(/could not be read to check it/);
    } finally {
      reads.mockRestore();
      real.mockRestore();
    }
  });
});
