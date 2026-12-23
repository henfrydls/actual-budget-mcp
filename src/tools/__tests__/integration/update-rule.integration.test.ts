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
import { registerCreateRule } from '../../write/create-rule.js';
import { registerUpdateRule } from '../../write/update-rule.js';
import { getRules } from '../../read/get-rules.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';

type Part = { field?: string; op: string; value?: unknown; options?: unknown };
type Rule = {
  id: string;
  stage: string | null;
  conditionsOp: string;
  conditions: Part[];
  actions: Part[];
};
type Handler = (args: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

/** Changing a rule in place, against the real engine (#225). */
describe.skipIf(skip)('update_rule', () => {
  const handlers: Record<string, Handler> = {};
  let checking = '';
  let shop = '';
  let kiosk = '';
  let food = '';
  let fun = '';

  const call = async (tool: string, args: object) => {
    const reply = await handlers[tool](args);
    return { text: reply.content[0].text, isError: Boolean(reply.isError) };
  };
  const update = (rule_id: string, args: object) => call('update_rule', { rule_id, ...args });
  const all = async () => (await api.getRules()) as unknown as Rule[];
  const read = async (id: string) => (await all()).find((rule) => rule.id === id)!;
  /** Saves a rule through the engine, which takes shapes create_rule does not. */
  const save = async (rule: object) => {
    const made = (await api.createRule({
      stage: null,
      conditionsOp: 'and',
      conditions: [{ field: 'payee', op: 'is', value: shop }],
      actions: [{ op: 'set', field: 'category', value: food }],
      ...rule,
    } as never)) as unknown as { id: string };
    return await read(made.id);
  };
  const refused = async (rule: Rule, args: object, why: RegExp) => {
    const before = await all();
    const reply = await update(rule.id, args);
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(why);
    expect(await all()).toEqual(before);
  };

  beforeAll(async () => {
    await initTestEngine();
    for (const register of [registerCreateRule, registerUpdateRule]) {
      register({
        tool: (name: string, _d: string, _s: unknown, _a: unknown, handler: never) => {
          handlers[name] = handler;
        },
      } as never);
    }
  }, 60_000);

  beforeEach(async () => {
    await createFreshBudget(async () => {
      checking = await api.createAccount({ name: 'Checking' } as never, 0);
      shop = await api.createPayee({ name: 'Shop' } as never);
      kiosk = await api.createPayee({ name: 'Kiosk' } as never);
      const group = await api.createCategoryGroup({ name: 'Home' } as never);
      food = await api.createCategory({ name: 'Food', group_id: group } as never);
      fun = await api.createCategory({ name: 'Fun', group_id: group } as never);
    });
  }, 60_000);

  afterAll(async () => {
    await shutdownTestEngine();
  });

  it('changes one part and keeps the id, the stage and everything else', async () => {
    const rule = await save({ stage: 'pre', conditionsOp: 'or' });

    const reply = await update(rule.id, { action_value: 'Fun' });

    expect(reply.isError).toBe(false);
    expect(await all()).toEqual([
      {
        ...rule,
        actions: [expect.objectContaining({ op: 'set', field: 'category', value: fun })],
      },
    ]);
  }, 60_000);

  it('answers with the rule as get_rules shows it', async () => {
    const rule = await save({ stage: 'post' });

    const { text } = await update(rule.id, { condition_op: 'oneOf', condition_value: ['Shop', 'Kiosk'] });

    const listed = (await getRules()).split('\n');
    const at = listed.indexOf(`Rule: ${rule.id}`);
    expect(at).toBeGreaterThan(-1);
    expect(text).toContain(listed.slice(at + 1, at + 4).join('\n'));
    expect(text).toContain('IF payee oneOf Shop, Kiosk');
    expect((await read(rule.id)).conditions[0].value).toEqual([shop, kiosk]);
  }, 60_000);

  it('is what runs on the next import', async () => {
    const rule = await save({});
    await update(rule.id, { condition_value: 'Kiosk', action_value: 'Fun' });

    await api.importTransactions(checking, [
      { account: checking, date: '2026-12-01', amount: -100, payee_name: 'Shop', imported_id: 'a' },
      { account: checking, date: '2026-12-01', amount: -200, payee_name: 'Kiosk', imported_id: 'b' },
    ] as never);

    const rows = await api.getTransactions(checking, '2026-12-01', '2026-12-01');
    const category = (amount: number) => rows.find((row) => row.amount === amount)!.category;
    expect(category(-100)).toBeFalsy();
    expect(category(-200)).toBe(fun);
  }, 60_000);

  it('keeps the value when only the operator changes', async () => {
    const amount = await save({ conditions: [{ field: 'amount', op: 'gt', value: -4550 }] });
    await update(amount.id, { condition_op: 'lt' });
    expect((await read(amount.id)).conditions[0]).toMatchObject({ op: 'lt', value: -4550 });

    const payee = await save({});
    await update(payee.id, { condition_op: 'oneOf' });
    expect((await read(payee.id)).conditions[0]).toMatchObject({ op: 'oneOf', value: [shop] });
    await update(payee.id, { condition_op: 'isNot' });
    expect((await read(payee.id)).conditions[0]).toMatchObject({ op: 'isNot', value: shop });

    const list = await save({ conditions: [{ field: 'payee', op: 'oneOf', value: [shop, kiosk] }] });
    await refused(list, { condition_op: 'is' }, /Pass condition_value as well/);
  }, 60_000);

  it('keeps both of two changes sent at the same time', async () => {
    const rule = await save({});
    await Promise.all([
      update(rule.id, { condition_value: 'Kiosk' }),
      update(rule.id, { action_value: 'Fun' }),
    ]);
    const after = await read(rule.id);
    expect([after.conditions[0].value, after.actions[0].value]).toEqual([kiosk, fun]);
  }, 60_000);

  it('changes the stage only when it is given', async () => {
    const rule = await save({ stage: 'pre' });
    await update(rule.id, { condition_value: 'Kiosk' });
    expect((await read(rule.id)).stage).toBe('pre');
    await update(rule.id, { stage: 'post' });
    expect((await read(rule.id)).stage).toBe('post');
    expect((await update(rule.id, { stage: 'null' })).text).toContain('Stage: default');
    expect((await read(rule.id)).stage).toBeNull();
  }, 60_000);

  it.each([
    [{ action_field: 'amount', action_value: '12.345' }],
    [{ action_field: 'cleared', action_value: 'banana' }],
    [{ action_field: 'transfer', action_value: 'x' }],
    [{ action_value: 'No such category' }],
    [{ condition_op: 'contains', condition_value: 'Sho' }],
    [{ condition_field: 'transfer', condition_value: 'true' }],
    [{ condition_value: 'No such payee' }],
    [{ condition_op: 'is', condition_value: ['Shop', 'Kiosk'] }],
  ])('refuses %j with the words create_rule uses', async (args) => {
    const rule = await save({});
    const created = await call('create_rule', {
      condition_field: 'payee',
      condition_op: 'is',
      condition_value: 'Shop',
      action_field: 'category',
      action_value: 'Food',
      ...args,
    });
    expect(created.isError).toBe(true);
    const before = await all();

    const reply = await update(rule.id, args);

    expect(reply).toEqual(created);
    expect(await all()).toEqual(before);
  }, 60_000);

  it('asks for the value when the field changes', async () => {
    const rule = await save({});
    await refused(rule, { condition_field: 'notes' }, /Pass condition_value as well/);
    await refused(rule, { action_field: 'payee' }, /value the action has now is for category, not for payee/);
  }, 60_000);

  it('refuses rules with more than one condition or action', async () => {
    const condition = { field: 'payee', op: 'is', value: shop };
    const action = { op: 'set', field: 'category', value: food };
    const two = await save({ conditions: [condition, { field: 'notes', op: 'is', value: 'x' }] });
    const both = await save({ actions: [action, { op: 'set', field: 'notes', value: 'x' }] });

    await refused(two, { action_value: 'Fun' }, /has 2 conditions and 1 action,/);
    await refused(both, { stage: 'pre' }, /has 1 condition and 2 actions,/);
  }, 60_000);

  it('refuses the rule of a schedule', async () => {
    await api.createSchedule({
      name: 'Rent',
      posts_transaction: false,
      payee: shop,
      account: checking,
      amount: -1000,
      amountOp: 'is',
      date: '2027-01-01',
    } as never);
    const rule = (await all()).find((r) => r.actions.some((a) => a.op === 'link-schedule'))!;

    await refused(rule, { stage: 'pre' }, /belongs to a schedule/);
  }, 60_000);

  it('leaves a half it cannot write as it is, and refuses to change it', async () => {
    const range = await save({
      conditions: [{ field: 'amount', op: 'isbetween', value: { num1: -2000, num2: -1000 } }],
    });
    expect((await update(range.id, { action_value: 'Fun' })).isError).toBe(false);
    expect((await read(range.id)).conditions).toEqual(range.conditions);
    await refused(range, { condition_op: 'lt' }, /Pass condition_value as well/);

    const outflow = await save({
      conditions: [{ field: 'amount', op: 'gt', value: 1000, options: { outflow: true } }],
    });
    expect((await update(outflow.id, { action_value: 'Fun' })).isError).toBe(false);
    expect((await read(outflow.id)).conditions).toEqual(outflow.conditions);
    await refused(outflow, { condition_value: '20' }, /such as inflow or outflow/);

    const prepend = await save({ actions: [{ op: 'prepend-notes', value: 'x' }] });
    expect((await update(prepend.id, { condition_value: 'Kiosk' })).isError).toBe(false);
    expect((await read(prepend.id)).actions).toEqual(prepend.actions);
    await refused(prepend, { action_field: 'notes', action_value: 'y' }, /kind that this tool cannot/);

    const template = await save({
      actions: [{ op: 'set', field: 'notes', value: '', options: { template: '{{payee}}' } }],
    });
    await refused(template, { action_value: 'y' }, /such as a template/);
  }, 60_000);

  it('says so when there is no rule, no change, or nothing to do', async () => {
    const rule = await save({});
    await refused({ ...rule, id: 'nope' }, { stage: 'pre' }, /No rule with id nope exists/);
    await refused(rule, {}, /No changes given/);

    const reply = await update(rule.id, { action_value: 'food' });
    expect(reply.isError).toBe(false);
    expect(reply.text).toMatch(/^The rule already is like this. Nothing was changed/);
  }, 60_000);
});
