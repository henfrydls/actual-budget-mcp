import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});
vi.mock('../../../connection.js', () => ({
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import { initTestEngine, shutdownTestEngine, createFreshBudget, api } from './actual-engine.js';
import { createRuleFromInput } from '../../write/create-rule.js';
import { updateRuleFromInput } from '../../write/update-rule.js';
import { getRules } from '../../read/get-rules.js';

describe.skipIf(process.env.SKIP_ACTUAL_INTEGRATION === '1')('a rule that sets the date', () => {
  let account = '';
  const fresh = (name: string) =>
    createFreshBudget(async () => {
      account = await api.createAccount({ name: 'Checking', type: 'checking' } as never, 0);
    }, name);
  const rule = (value: unknown, field = 'date') =>
    api.createRule({
      stage: null,
      conditionsOp: 'and',
      conditions: [{ field: 'notes', op: 'is', value: 'match' }],
      actions: [{ op: 'set', field, value }],
    } as never);
  const input = (action_value: string) => ({
    condition_field: 'notes',
    condition_op: 'is',
    condition_value: 'match',
    action_field: 'date',
    action_value,
  });
  const batch = () =>
    api.importTransactions(account, [
      { date: '2026-06-01', amount: -100, notes: 'match' },
      { date: '2026-06-02', amount: -200, notes: 'other' },
    ] as never);
  const dates = async () =>
    (await api.getTransactions(account, '1900-01-01', '9999-12-31')).map((t) => t.date).sort();

  beforeAll(initTestEngine, 60_000);
  afterAll(shutdownTestEngine);

  it.each(['yesterday', '2026-02-31', '2026-13-01', '31/12/2026', ''])(
    'refuses "%s", and saves nothing',
    async (value) => {
      await fresh('refuse');
      await expect(createRuleFromInput(input(value) as never)).rejects.toThrow(/YYYY-MM-DD/);
      expect(await api.getRules()).toEqual([]);
    },
  );

  const when = (condition_op: string, condition_value: string) => ({
    condition_field: 'date',
    condition_op,
    condition_value,
    action_field: 'notes',
    action_value: 'x',
  });
  it.each([
    ['is', '2026-02-31'],
    ['is', '2026-13'],
    ['is', 'yesterday'],
    ['gt', '2026-02'],
    ['isapprox', '2026'],
    ['isNot', '2026-02-01'],
  ])('a condition on date with %s "%s" says what is wrong, and saves nothing', async (op, value) => {
    await fresh('refuse-condition');
    await expect(createRuleFromInput(when(op, value) as never)).rejects.toThrow(
      /Use is, isapprox|is not a day that exists.*YYYY-MM-DD/,
    );
    expect(await api.getRules()).toEqual([]);
  });
  it.each([
    ['is', '2026-02-28'],
    ['is', '2026-02'],
    ['is', '2026'],
    ['gte', '2026-02-28'],
    ['isapprox', '2026-02-28'],
  ])('a condition on date with %s "%s" is saved', async (op, value) => {
    await fresh('accept-condition');
    await createRuleFromInput(when(op, value) as never);
    expect(await api.getRules()).toHaveLength(1);
  });

  it('takes a day that exists, which an import then uses', async () => {
    await fresh('accept');
    await createRuleFromInput(input('2026-06-15') as never);
    await batch();
    expect(await dates()).toEqual(['2026-06-02', '2026-06-15']);
  });

  it('update_rule refuses one too', async () => {
    await fresh('update');
    const saved = (await rule('2026-06-15')) as { id: string };
    await expect(
      updateRuleFromInput({ rule_id: saved.id, action_value: 'yesterday' } as never),
    ).rejects.toThrow(/YYYY-MM-DD/);
  });

  // What the engine does with each, which is what the listing has to warn of.
  it.each([
    ['yesterday', 'fails'],
    ['31/12/2026', 'fails'],
    ['', 'fails'],
    [null, 'fails'],
    ['2026-02-31', 'does not exist'],
    ['2026-13-01', 'does not exist'],
  ])(
    'get_rules marks one already saved with %j',
    async (value, said) => {
      await fresh('marked');
      await rule(value);
      const arrived = await batch().then(
        () => true,
        () => false,
      );
      // The neighbour of the row the rule matches, which did nothing wrong.
      expect((await dates()).includes('2026-06-02')).toBe(arrived);
      expect(arrived).toBe(said !== 'fails');
      const text = await getRules({});
      expect(text).toMatch(new RegExp(`warning: .*date.*${said}`));
      expect(text).toMatch(/1 line above is marked/);
    },
  );

  it('leaves a good date and a template alone', async () => {
    await fresh('unmarked');
    await rule('2026-06-15');
    await api.createRule({
      stage: null,
      conditionsOp: 'and',
      conditions: [{ field: 'notes', op: 'is', value: 'match' }],
      actions: [{ op: 'set', field: 'date', value: '', options: { template: '{{today}}' } }],
    } as never);
    expect(await getRules({})).not.toContain('warning');
  });
});
