import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { describeError } from '../../utils/errors.js';
import { STORED_DECIMAL_PLACES } from '../../utils/money.js';
import { NUMBER_FIELDS } from '../../utils/rule-fields.js';
import { makeQueue } from '../../utils/serialize.js';
import { syncNow } from '../../utils/sync-clock.js';
import {
  RULE_VALUE,
  describeSavedRule,
  readRuleAction,
  readRuleCondition,
  type RuleValue,
} from './create-rule.js';

export interface UpdateRuleInput {
  rule_id: string;
  condition_field?: string;
  condition_op?: string;
  /** A list for `oneOf` and `notOneOf`, a single value for everything else. */
  condition_value?: RuleValue | RuleValue[];
  action_field?: string;
  action_value?: RuleValue;
  stage?: 'null' | 'pre' | 'post';
}

/** A condition or an action as the engine returns it. */
interface Part {
  field?: string;
  op: string;
  value?: unknown;
  options?: Record<string, unknown> | null;
}

interface StoredRule {
  id: string;
  stage: string | null;
  conditionsOp: string;
  conditions: Part[];
  actions: Part[];
}

/**
 * One change to a rule at a time. A rule is saved whole, so of two calls sent
 * together, one for the condition and one for the action, the second would
 * put back the half the first had just changed.
 */
const queueRuleUpdate = makeQueue();

const NOTHING = 'Nothing was changed.';

/** Options that say something. The app also saves ones that are off, such as `splitIndex: 0`. */
const hasOptions = (part: Part) => Object.values(part.options ?? {}).some(Boolean);

/**
 * The value a condition has now, as a caller would write it, or undefined
 * when there is no way to write it here: a range, a recurrence, or nothing.
 */
function asInput(field: string, op: string, value: unknown): RuleValue | RuleValue[] | undefined {
  if (Array.isArray(value)) {
    if (op === 'oneOf' || op === 'notOneOf') return value as RuleValue[];
    return value.length === 1 ? asInput(field, op, value[0]) : undefined;
  }
  // Stored in the smallest unit, and read back in the unit people write.
  if (typeof value === 'number' && NUMBER_FIELDS.has(field)) {
    return value / 10 ** STORED_DECIMAL_PLACES;
  }
  return ['string', 'number', 'boolean'].includes(typeof value) ? (value as RuleValue) : undefined;
}

/** The condition with the change in it, checked the way `create_rule` checks one. */
async function changeCondition(current: Part, input: UpdateRuleInput) {
  if (hasOptions(current)) {
    throw new Error(
      'This condition has a setting that this tool cannot write, such as inflow or outflow, and ' +
        `changing it here would lose it. Change it in Actual. ${NOTHING}`,
    );
  }
  const field = input.condition_field ?? current.field!;
  const op = input.condition_op ?? current.op;
  let value = input.condition_value;
  if (value === undefined && field === current.field) value = asInput(field, op, current.value);
  if (value === undefined) {
    throw new Error(
      `Pass condition_value as well: the value the condition has now does not work with ` +
        `${field} ${op}. ${NOTHING}`,
    );
  }
  return await readRuleCondition(field, op, value);
}

/** The action with the change in it, checked the way `create_rule` checks one. */
async function changeAction(current: Part, input: UpdateRuleInput) {
  if (current.op !== 'set' || hasOptions(current)) {
    throw new Error(
      'This action is of a kind that this tool cannot write, such as a template, a formula or ' +
        `anything other than setting a field. Change it in Actual. ${NOTHING}`,
    );
  }
  const field = input.action_field ?? current.field!;
  if (input.action_value === undefined) {
    if (field !== current.field) {
      throw new Error(
        `Pass action_value as well: the value the action has now is for ${current.field}, not ` +
          `for ${field}. ${NOTHING}`,
      );
    }
    return null;
  }
  return await readRuleAction(field, input.action_value);
}

/** Refuse the rules that this input cannot describe without losing a part (#225). */
async function requireEditable(rule: StoredRule): Promise<void> {
  const linked =
    rule.actions.some((action) => action.op === 'link-schedule') ||
    (await api.getSchedules()).some((s) => (s as { rule?: string }).rule === rule.id);
  if (linked) {
    throw new Error(
      `This rule belongs to a schedule, which writes it. Change the schedule with save_schedule. ${NOTHING}`,
    );
  }
  if (rule.conditions.length !== 1 || rule.actions.length !== 1) {
    const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
    throw new Error(
      `This rule has ${count(rule.conditions.length, 'condition')} and ` +
        `${count(rule.actions.length, 'action')}, and this tool only changes rules with one of ` +
        `each. Change it in Actual. ${NOTHING}`,
    );
  }
}

const same = (a: Part, b: Part) =>
  a.field === b.field && a.op === b.op && JSON.stringify(a.value) === JSON.stringify(b.value);

/**
 * Change part of a rule and leave the rest as it is stored (#225).
 *
 * The half that is not being changed goes back exactly as it was read, so a
 * rule can keep a condition this tool could not have written, such as a range
 * of amounts, while its action changes.
 *
 * Returns the lines reported back to the caller.
 */
export async function updateRuleFromInput(input: UpdateRuleInput): Promise<string[]> {
  const { rule_id, ...changes } = input;
  if (Object.values(changes).every((value) => value === undefined)) {
    throw new Error(`No changes given. Pass at least one part of the rule to change.`);
  }

  await ensureConnection();

  const find = async () =>
    ((await api.getRules()) as unknown as StoredRule[]).find((rule) => rule.id === rule_id);
  const current = await find();
  if (!current) {
    throw new Error(`No rule with id ${rule_id} exists. ${NOTHING} get_rules lists them.`);
  }
  await requireEditable(current);

  const [oldCondition] = current.conditions;
  const [oldAction] = current.actions;
  const touches = (...values: unknown[]) => values.some((value) => value !== undefined);
  const condition = touches(input.condition_field, input.condition_op, input.condition_value)
    ? await changeCondition(oldCondition, input)
    : null;
  const action = touches(input.action_field, input.action_value)
    ? await changeAction(oldAction, input)
    : null;

  const rule = {
    ...current,
    stage:
      input.stage === undefined ? current.stage : input.stage === 'null' ? null : input.stage,
    conditions: [condition?.stored ?? oldCondition],
    actions: [action?.stored ?? oldAction],
  };

  const unchanged =
    rule.stage === current.stage &&
    same(rule.conditions[0], oldCondition) &&
    same(rule.actions[0], oldAction);
  let saved: StoredRule = rule;
  if (!unchanged) {
    await api.updateRule(rule as never);
    await syncNow();
    // Shown from the budget. The change is saved by now, so a failure to read
    // it back falls back on what was sent rather than answering with an error.
    saved = (await find().catch(() => undefined)) ?? rule;
  }

  const { described, note } = await describeSavedRule(
    saved,
    unchanged ? NOTHING : 'The rule is updated.',
  );
  return [
    unchanged ? 'The rule already is like this. Nothing was changed:' : 'Rule updated:',
    `  Stage: ${described.stage} | Conditions: ${described.conditionsOp}`,
    ...described.conditions,
    ...described.actions,
    ...(condition?.matched ?? []),
    ...(action?.matched ?? []),
    ...note,
    `  ID: ${rule_id}`,
  ];
}

export function registerUpdateRule(server: Registrar): void {
  server.tool(
    'update_rule',
    'Change the condition, the action or the stage of a rule, keeping its id. Pass only what changes, ' +
      'with the same values create_rule takes. It works on rules with one condition and one action, and ' +
      'not on the rule of a schedule. Transactions already there are not changed.',
    {
      rule_id: z.string().describe('Rule ID, from get_rules'),
      condition_field: z.string().optional().describe('New field to match. Needs condition_value'),
      condition_op: z.string().optional().describe('New operator'),
      condition_value: z
        .union([RULE_VALUE, z.array(RULE_VALUE)])
        .optional()
        .describe('New value to match. For oneOf and notOneOf, the whole list'),
      action_field: z.string().optional().describe('New field to set. Needs action_value'),
      action_value: RULE_VALUE.optional().describe('New value to set'),
      stage: z
        .enum(['null', 'pre', 'post'])
        .optional()
        .describe('New stage. "null" is the default one'),
    },
    { title: 'Edit automation rule', readOnlyHint: false, idempotentHint: true },
    async (input) => {
      try {
        const lines = await queueRuleUpdate(() => updateRuleFromInput(input));
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      } catch (error) {
        const message = describeError(error);
        return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
      }
    },
  );
}
