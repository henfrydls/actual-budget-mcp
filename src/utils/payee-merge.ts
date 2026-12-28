import * as api from '@actual-app/api';
import { requireConfirmation, type DeletionOutcome } from './confirm.js';
import { describeError } from './errors.js';
import { resolvePayeeIn } from './resolvers.js';
import { describeRule, loadRuleNames } from './rule-describe.js';
import { ruleTest, type RuleCondition } from './rule-match.js';
import { syncNow } from './sync-clock.js';
import { transactionsQuery } from './transaction-query.js';

export interface MergePayeeInput {
  payee: string;
  merge_into: string;
  confirm?: boolean;
  confirm_name?: string;
}

interface Payee {
  id: string;
  name: string;
  transfer_acct?: string | null;
}

interface Part {
  field?: string;
  op: string;
  value?: unknown;
  options?: unknown;
}

interface Rule {
  id: string;
  stage: string | null;
  conditionsOp: string;
  conditions: Part[];
  actions: Part[];
}

const NOTHING = 'Nothing was changed.';

/** How many rules or names a preview lists before it only counts them. */
const MAX_LISTED = 10;

/**
 * The payee an id or a whole name stands for.
 *
 * Never part of a name, because a merge cannot be undone. The payee of an
 * account is refused: measured, the engine leaves it alone and gives no error.
 */
function findMergeable(payees: Payee[], nameOrId: string, field: string): Payee {
  const wanted = nameOrId.trim();
  if (wanted === '') throw new Error(`${field} cannot be blank. ${NOTHING}`);
  const named = (p: Payee) => p.name.trim().toLowerCase() === wanted.toLowerCase();
  const own =
    payees.find((p) => p.id === wanted && p.transfer_acct) ??
    (payees.some((p) => p.id === wanted || (!p.transfer_acct && named(p)))
      ? undefined
      : payees.find((p) => p.transfer_acct && named(p)));
  if (own) {
    throw new Error(
      `"${own.name}" is the payee that stands for your account of that name. Actual uses it for ` +
        `transfers, and it cannot be merged. ${NOTHING}`,
    );
  }
  try {
    const id = resolvePayeeIn(payees, wanted);
    return payees.find((p) => p.id === id)!;
  } catch (error) {
    throw new Error(`${describeError(error)} ${NOTHING}`);
  }
}

/** How many transactions have this payee. A split counts once, with its parts. */
async function countTransactions(payee: string): Promise<number> {
  const { data } = (await api.runQuery(
    transactionsQuery('all').filter({ payee }).select(['id', 'parent_id']) as never,
  )) as { data: Array<{ id: string; parent_id: string | null }> };
  return new Set(data.map((row) => row.parent_id ?? row.id)).size;
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function listed(items: string[]): string[] {
  const more = items.length - MAX_LISTED;
  return more > 0 ? [...items.slice(0, MAX_LISTED), `and ${more} more`] : items;
}

const uses = (part: Part, payee: string) =>
  part.field === 'payee' &&
  (Array.isArray(part.value) ? part.value.includes(payee) : part.value === payee);

/** What a rule compares, once `from` is `to`. */
function merged(parts: Part[], from: string, to: string): string {
  const swap = (part: Part): Part => {
    if (part.field !== 'payee') return part;
    if (!Array.isArray(part.value)) return { ...part, value: part.value === from ? to : part.value };
    const value = [...new Set(part.value.map((id) => (id === from ? to : id)))].sort();
    // Measured: a oneOf of both is left as a oneOf of one, which is an `is`.
    return part.op === 'oneOf' && value.length === 1
      ? { ...part, op: 'is', value: value[0] }
      : { ...part, value };
  };
  return JSON.stringify(
    parts
      .map(swap)
      .map((p) => JSON.stringify([p.field, p.op, p.value, p.options ?? null]))
      .sort(),
  );
}

/** Whether two rules set the same field to different values. */
function disagree(a: Rule, b: Rule, from: string, to: string): boolean {
  const sets = (rule: Rule) =>
    rule.actions.filter((action) => action.op === 'set').map((action) => ({
      field: action.field,
      value: JSON.stringify([
        action.field === 'payee' && action.value === from ? to : action.value,
        action.options ?? null,
      ]),
    }));
  return sets(a).some((x) => sets(b).some((y) => x.field === y.field && x.value !== y.value));
}

/** Pairs of rules that start to match the same transactions and disagree. */
function clashes(rules: Rule[], from: string, to: string): Array<[Rule, Rule]> {
  const when = (rule: Rule, source: string) =>
    [rule.stage ?? 'default', rule.conditionsOp, merged(rule.conditions, source, to)].join();
  const pairs: Array<[Rule, Rule]> = [];
  rules.forEach((a, i) => {
    for (const b of rules.slice(i + 1)) {
      if (when(a, from) !== when(b, from) || when(a, to) === when(b, to)) continue;
      if (disagree(a, b, from, to)) pairs.push([a, b]);
    }
  });
  return pairs;
}

/** Whether a rule that goes by the name of the payee tells the two apart. */
function goesByName(rule: Rule, from: string, to: string): boolean {
  return (
    rule.actions.some((a) => a.field === 'payee_name' && a.value === from) ||
    rule.conditions.some((condition) => {
      if (condition.field !== 'payee_name') return false;
      const rule = ruleTest({ conditions: [condition as RuleCondition], conditionsOp: 'and' });
      // One that cannot be checked is shown rather than left out.
      if (!('test' in rule)) return true;
      return rule.test({ payee_name: from }) !== rule.test({ payee_name: to });
    })
  );
}

/**
 * The saved filters, reports and dashboard widgets that look for this payee.
 *
 * Measured: they keep its id after a merge, and a search by that id finds
 * nothing.
 */
async function savedSearches(payee: string): Promise<string[]> {
  const read = async (table: string, fields: string[]) =>
    ((await api.runQuery(api.q(table).select(fields) as never)) as {
      data: Array<{ name?: string | null; type?: string; meta?: { name?: string } | null }>;
    }).data.filter((row) => JSON.stringify(row).includes(payee));
  const filters = await read('transaction_filters', ['name', 'conditions']);
  const reports = await read('custom_reports', ['name', 'conditions']);
  const widgets = await read('dashboard', ['type', 'meta']);
  return [
    ...filters.map((f) => `filter "${f.name}"`),
    ...reports.map((r) => `report "${r.name}"`),
    ...widgets.map((w) => `dashboard widget "${w.meta?.name ?? w.type}"`),
  ];
}

/**
 * Merge one payee into another, behind the confirmation of the deletes (#149).
 *
 * Everything that can go wrong is refused here first. Measured, the engine
 * deletes a payee that is merged into itself, fails with an error about its
 * own code for an id it does not have, and does nothing for an account's.
 */
export async function mergePayeeGuarded(input: MergePayeeInput): Promise<DeletionOutcome> {
  const payees = (await api.getPayees()) as Payee[];
  const from = findMergeable(payees, input.payee, 'payee');
  const to = findMergeable(payees, input.merge_into, 'merge_into');
  if (from.id === to.id) {
    throw new Error(`payee and merge_into are both "${from.name}". ${NOTHING}`);
  }

  const rules = (await api.getRules()) as unknown as Rule[];
  const isSchedule = (rule: Rule) => rule.actions.some((a) => a.op === 'link-schedule');
  const own = rules.filter((rule) => !isSchedule(rule));
  const moving = own.filter((r) => [...r.conditions, ...r.actions].some((p) => uses(p, from.id)));
  const schedules = ((await api.getSchedules()) as Array<{
    id: string;
    name?: string | null;
    payee?: string | null;
  }>).filter((s) => s.payee === from.id);
  const moved = await countTransactions(from.id);
  const had = await countTransactions(to.id);

  const names = await loadRuleNames();
  const say = (rule: Rule) => {
    const { conditions, actions } = describeRule(rule, names);
    return [...conditions, ...actions].map((line) => line.trim()).join(' ');
  };
  const clashing = clashes(own, from.id, to.id);
  const byName = own.filter((rule) => goesByName(rule, from.name, to.name));
  const searches = await savedSearches(from.id);
  const list = (title: string, items: string[]) =>
    items.length === 0 ? [] : [title, ...listed(items).map((item) => `  ${item}`)];

  const confirmation = requireConfirmation({
    opening: `Merge payee "${from.name}" into "${to.name}". Nothing was changed yet.`,
    subject: `"${from.name}" goes away and "${to.name}" stays. This cannot be undone.`,
    losses: [
      `  Transactions that move: ${moved}. "${to.name}" already has ${had}.`,
      ...list(
        `  Rules that change to "${to.name}": ${moving.length}`,
        moving.map((rule) => `  ${say(rule)}`),
      ),
      ...list(
        `  Schedules that change to "${to.name}": ${schedules.length}`,
        schedules.map((s) => `  ${s.name ?? `(unnamed, ${s.id})`}`),
      ),
      ...list(
        '  These rules would match the same transactions and set different values:',
        clashing.map(([a, b]) => `  ${say(a)} / ${say(b)}`),
      ),
      ...list(
        `  These rules go by the name, so they do not treat "${to.name}" as they treat "${from.name}":`,
        byName.map((rule) => `  ${say(rule)}`),
      ),
      ...list(
        `  These keep looking for "${from.name}" and stop finding anything:`,
        searches.map((item) => `  ${item}`),
      ),
    ],
    confirmName: from.name,
    action: 'merge them',
    input,
  });
  if (!confirmation.confirmed) {
    return { deleted: false, preview: true, lines: confirmation.lines };
  }

  await api.mergePayees(to.id, [from.id]);
  await syncNow();

  const left = await api.getPayees().catch(() => null);
  if (left?.some((p) => p.id === from.id)) {
    return {
      deleted: false,
      lines: [`"${from.name}" could not be merged: it is still in the budget.`],
    };
  }
  const total = left && (await countTransactions(to.id).catch(() => null));
  return {
    deleted: true,
    lines: [
      total === null
        ? `Payee "${from.name}" was sent to be merged into "${to.name}", but the budget could not be read to check it.`
        : `Payee "${from.name}" merged into "${to.name}", which now has ${count(total, 'transaction')}.`,
      `If an import brings "${from.name}" again, Actual creates it again, unless a rule with ` +
        `imported_payee sets the payee to "${to.name}" (create_rule).`,
    ],
  };
}
