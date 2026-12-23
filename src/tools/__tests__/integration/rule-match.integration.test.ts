import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});

import {
  api,
  createFreshBudget,
  initTestEngine,
  shutdownTestEngine,
  testInternal,
} from './actual-engine.js';
import { transactionsQuery } from '../../../utils/transaction-query.js';
import { ruleTest, type RuleCondition } from '../../../utils/rule-match.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';

/** Empty, cased, accented, with the two wildcards of a query, tagged, and on two lines. */
const TEXTS = [
  undefined, null, '', 'Uber', 'UBER EATS', 'Café Ñandú', '100% off', '100 off', 'a_b', 'axb',
  'x #food y', '#Food', '##food', '#foods', 'line\nbreak', 'uber.com',
];

/**
 * `ruleTest` against the engine, one saved rule per condition (#301).
 *
 * The engine is asked by running every rule on every row, with only the rule
 * under test in the budget, and seeing which rows come back changed.
 */
describe.skipIf(skip)('a condition matches the rows the engine matches', () => {
  let rows: Array<Record<string, unknown> & { id: string }> = [];
  const ids = { payee: '', category: '', group: '', account: '' };

  const check = async (conditions: RuleCondition[], conditionsOp = 'and') => {
    const { id } = (await api.createRule({
      stage: null,
      conditionsOp,
      conditions,
      actions: [{ op: 'append-notes', value: '@@' }],
    } as never)) as unknown as { id: string };
    const saved = (await api.getRules()).find((rule) => rule.id === id)!;
    const built = ruleTest(saved as never);
    if ('unknown' in built) throw new Error(`not checked: ${JSON.stringify(built.unknown)}`);
    const wrong: unknown[] = [];
    for (const row of rows) {
      const ran = (await testInternal().send('rules-run' as never, { transaction: row } as never)) as {
        notes?: string;
      };
      const fired = String(ran.notes).endsWith('@@');
      if (built.test(row) !== fired) wrong.push({ conditions, fired, notes: row.notes, date: row.date });
    }
    await api.deleteRule(id);
    expect(wrong).toEqual([]);
  };

  beforeAll(async () => {
    await initTestEngine();
    let checking = '';
    let outside = '';
    const categories: string[] = [];
    await createFreshBudget(async () => {
      checking = await api.createAccount({ name: 'Checking' } as never, 0);
      outside = await api.createAccount({ name: 'Outside', offbudget: true } as never, 0);
      ids.group = await api.createCategoryGroup({ name: 'Home' } as never);
      for (const name of ['Food', 'Fun']) {
        categories.push(await api.createCategory({ name, group_id: ids.group } as never));
      }
    }, 'rule-match');
    const list = TEXTS.map((text, i) => ({
      date: `2026-0${(i % 9) + 1}-15`,
      amount: (i % 2 ? 1 : -1) * 100 * (i + 1),
      notes: text,
      payee_name: text || undefined,
      imported_payee: text || undefined,
      category: [undefined, ...categories][i % 3],
      cleared: i % 2 === 0,
    }));
    await api.addTransactions(checking, list as never);
    await api.addTransactions(outside, list.slice(0, 4) as never);
    const payees = await api.getPayees();
    ids.payee = payees.find((payee) => payee.name === 'Uber')!.id;
    ids.category = categories[0];
    ids.account = outside;
    const { data } = (await api.runQuery(transactionsQuery('all').select('*'))) as {
      data: typeof rows;
    };
    rows = data.map((row) => ({
      ...row,
      payee_name: payees.find((payee) => payee.id === row.payee)?.name,
      ...(row.category ? { category_group: ids.group } : {}),
    }));
    expect(rows).toHaveLength(TEXTS.length + 4);
  }, 60_000);

  afterAll(async () => {
    await shutdownTestEngine();
  });

  it.each(['notes', 'imported_payee', 'payee_name'])('text in %s', async (field) => {
    const values = ['Uber', 'uber', 'cafe', 'café', 'ñ', '100% off', '%', 'a_b', '_', '#food', 'break'];
    for (const op of ['is', 'isNot', 'contains', 'doesNotContain']) {
      for (const value of values) await check([{ field, op, value }]);
    }
    for (const op of ['is', 'isNot']) await check([{ field, op, value: '' }]);
    for (const value of ['^uber', 'U.*S', '\\d+', 'uber.com', '^$', '(']) {
      await check([{ field, op: 'matches', value }]);
    }
    for (const op of field === 'notes' ? ['hasTags', 'hasAnyTag'] : ['oneOf', 'notOneOf']) {
      const some = field === 'notes' ? ['#food', 'food', '#Food #x'] : [['uber', 'Café Ñandú'], []];
      for (const value of some) await check([{ field, op, value }]);
    }
  }, 120_000);

  it('ids', async () => {
    const fields = [
      ['payee', ids.payee],
      ['category', ids.category],
      ['category_group', ids.group],
      ['account', ids.account],
    ] as const;
    for (const [field, value] of fields) {
      for (const op of ['is', 'isNot']) {
        await check([{ field, op, value }]);
        await check([{ field, op, value: null }]);
      }
      for (const op of ['oneOf', 'notOneOf']) await check([{ field, op, value: [value] }]);
      for (const op of ['contains', 'doesNotContain', 'matches']) {
        await check([{ field, op, value: value.slice(0, 4) }]);
      }
    }
  }, 120_000);

  it('amounts, dates and true or false', async () => {
    const flows = [undefined, { inflow: true }, { outflow: true }];
    for (const op of ['is', 'isapprox', 'gt', 'gte', 'lt', 'lte']) {
      for (const value of [300, -300, 0]) {
        for (const options of flows) await check([{ field: 'amount', op, value, options }]);
      }
      for (const value of ['2026-03-15', '2026-03-13', '2026-03-12']) {
        await check([{ field: 'date', op, value }]);
      }
    }
    for (const options of flows) {
      await check([{ field: 'amount', op: 'isbetween', value: { num1: 600, num2: 200 }, options }]);
    }
    for (const value of ['2026-03', '2026']) await check([{ field: 'date', op: 'is', value }]);
    for (const field of ['cleared', 'reconciled', 'transfer', 'parent']) {
      for (const value of [true, false]) await check([{ field, op: 'is', value }]);
    }
  }, 120_000);

  it('several at once, with and or or', async () => {
    const conditions = [
      { field: 'notes', op: 'contains', value: 'uber' },
      { field: 'amount', op: 'gt', value: 0 },
    ];
    for (const op of ['and', 'or']) await check(conditions, op);
    await check([], 'and');
  }, 60_000);

  it('says which condition it cannot check, rather than guess', () => {
    for (const condition of [
      { field: 'date', op: 'is', value: { frequency: 'monthly', start: '2026-01-01' } },
      { field: 'account', op: 'onBudget', value: '' },
      { field: 'something new', op: 'is', value: 'x' },
    ]) {
      expect(ruleTest({ conditionsOp: 'and', conditions: [condition] })).toEqual({ unknown: condition });
    }
  });
});
