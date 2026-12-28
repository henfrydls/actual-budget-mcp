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

/** Whether two rules set the same thing to different values. */
function disagree(a: Rule, b: Rule, from: string, to: string): boolean {
  const sets = (rule: Rule) =>
    rule.actions.filter((action) => action.op === 'set').map((action) => {
      const { splitIndex = 0, ...how } = (action.options ?? {}) as { splitIndex?: number };
      return {
        // The same field of another part of a split is another thing.
        what: `${splitIndex} ${action.field}`,
        value: JSON.stringify([
          action.field === 'payee' && action.value === from ? to : action.value,
          how,
        ]),
      };
    });
  return sets(a).some((x) => sets(b).some((y) => x.what === y.what && x.value !== y.value));
}

/**
 * Pairs of rules that start to match the same transactions and disagree.
 *
 * Their stages are not compared: both run whatever the stage, and the last one
 * wins. With a single condition, neither is whether all or any have to match.
 */
function clashes(rules: Rule[], from: string, to: string): Array<[Rule, Rule]> {
  const when = (rule: Rule, source: string) =>
    [rule.conditions.length > 1 && rule.conditionsOp, merged(rule.conditions, source, to)].join();
  const pairs: Array<[Rule, Rule]> = [];
  rules.forEach((a, i) => {
    for (const b of rules.slice(i + 1)) {
      if (when(a, from) !== when(b, from) || when(a, to) === when(b, to)) continue;
      if (disagree(a, b, from, to)) pairs.push([a, b]);
    }
  });
  return pairs;
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Whether a rule that goes by the name of the payee tells the two apart. */
function goesByName(rule: Rule, from: string, to: string): boolean {
  if (sameName(from, to)) return false;
  const conditions = rule.conditions.filter((c) => c.field === 'payee_name') as RuleCondition[];
  const checked = ruleTest({ conditions, conditionsOp: rule.conditionsOp });
  return (
    rule.actions.some((a) => a.field === 'payee_name' && sameName(String(a.value), from)) ||
    ('test' in checked &&
      checked.test({ payee_name: from }) !== checked.test({ payee_name: to }))
  );
}

/** Conditions that were saved together, in a filter, a report or a widget. */
interface Search {
  conditions: Part[];
  conditionsOp?: string | null;
}

/** Whether a saved condition on the payee finds this one. */
function findsPayee({ op, value }: Part, payee: Payee): boolean {
  const plain = (text: unknown) =>
    String(text).normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
  switch (op) {
    case 'is':
      return value === payee.id;
    case 'isNot':
      return value !== payee.id;
    case 'oneOf':
      return (value as string[]).includes(payee.id);
    case 'notOneOf':
      return !(value as string[]).includes(payee.id);
    // Measured: these look at the name, and only `matches` minds the case.
    case 'contains':
      return plain(payee.name).includes(plain(value));
    case 'doesNotContain':
      return !plain(payee.name).includes(plain(value));
    case 'matches':
      return new RegExp(String(value)).test(payee.name);
  }
  throw new Error(`unknown condition: ${op}`);
}

function finds(search: Search, payee: Payee): boolean {
  const conditions = search.conditions.filter((c) => c.field === 'payee');
  return search.conditionsOp === 'or'
    ? conditions.some((c) => findsPayee(c, payee))
    : conditions.every((c) => findsPayee(c, payee));
}

/** A widget can keep its conditions at any depth: a formula has one set per query. */
function searchesIn(value: unknown): Search[] {
  if (value === null || typeof value !== 'object') return [];
  if (Array.isArray((value as Search).conditions)) return [value as Search];
  return Object.values(value).flatMap(searchesIn);
}

interface SavedRow {
  name?: string | null;
  type?: string;
  conditions?: Part[] | null;
  conditions_op?: string | null;
  meta?: { name?: string } | null;
}

/**
 * The saved filters, reports and dashboard widgets that find something else
 * after the merge.
 *
 * Measured: the engine does not touch their conditions, while the transactions
 * of `from` become transactions of `to`. It also saves conditions that cannot
 * be evaluated. Those are named, and never stop a merge.
 */
async function savedSearches(from: Payee, to: Payee) {
  const losing: string[] = [];
  const gaining: string[] = [];
  const unchecked: string[] = [];
  const check = async (kind: string, table: string, fields: string[]) => {
    const rows = await api
      .runQuery(api.q(table).select(fields) as never)
      .then((result) => (result as { data: SavedRow[] }).data)
      .catch(() => null);
    if (!rows) unchecked.push(`all the ${kind}s`);
    for (const row of rows ?? []) {
      const label = `${kind} "${row.name ?? row.meta?.name ?? row.type}"`;
      const searches = searchesIn([
        { conditions: row.conditions, conditionsOp: row.conditions_op },
        row.meta,
      ]);
      try {
        const loses = searches.some((s) => finds(s, from) && !finds(s, to));
        // One that asks for `to` gets more too, but that is what a merge is for.
        const gains = searches.some(
          (s) =>
            !finds(s, from) &&
            finds(s, to) &&
            s.conditions.some((c) => c.field === 'payee' && /not/i.test(c.op)),
        );
        if (loses) losing.push(label);
        if (gains) gaining.push(label);
      } catch {
        unchecked.push(label);
      }
    }
  };
  const saved = ['name', 'conditions', 'conditions_op'];
  await check('filter', 'transaction_filters', saved);
  await check('report', 'custom_reports', saved);
  await check('dashboard widget', 'dashboard', ['type', 'meta']);
  return { losing, gaining, unchecked };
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
  const { losing, gaining, unchecked } = await savedSearches(from, to);
  // With one name for both, only the id says which is which.
  const label = (p: Payee) =>
    sameName(from.name.trim(), to.name.trim()) ? `"${p.name}" (${p.id})` : `"${p.name}"`;
  const [goes, stays] = [label(from), label(to)];
  const list = (title: string, items: string[]) =>
    items.length === 0 ? [] : [title, ...listed(items).map((item) => `  ${item}`)];

  const confirmation = requireConfirmation({
    opening: `Merge payee ${goes} into ${stays}. Nothing was changed yet.`,
    subject: `${goes} goes away and ${stays} stays. This cannot be undone.`,
    losses: [
      `  Transactions that move: ${moved}. ${stays} already has ${had}.`,
      ...list(
        `  Rules that change to ${stays}: ${moving.length}`,
        moving.map((rule) => `  ${say(rule)}`),
      ),
      ...list(
        `  Schedules that change to ${stays}: ${schedules.length}`,
        schedules.map((s) => `  ${s.name ?? `(unnamed, ${s.id})`}`),
      ),
      ...list(
        '  These rules would match the same transactions and set different values:',
        clashing.map(([a, b]) => `  ${say(a)} / ${say(b)}`),
      ),
      ...list(
        `  These rules go by the name, so they do not treat ${stays} as they treat ${goes}:`,
        byName.map((rule) => `  ${say(rule)}`),
      ),
      ...list(
        `  These stop finding the transactions that were of ${goes}:`,
        losing.map((item) => `  ${item}`),
      ),
      ...list(
        `  These leave out ${goes} today, and start to find the transactions it had:`,
        gaining.map((item) => `  ${item}`),
      ),
      ...list(
        '  These could not be checked, and may find something else after the merge:',
        unchecked.map((item) => `  ${item}`),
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
      lines: [`${goes} could not be merged: it is still in the budget.`],
    };
  }
  const total = left && (await countTransactions(to.id).catch(() => null));
  return {
    deleted: true,
    lines: [
      total === null
        ? `Payee ${goes} was sent to be merged into ${stays}, but the budget could not be read to check it.`
        : `Payee ${goes} merged into ${stays}, which now has ${count(total, 'transaction')}.`,
      // An import looks for the name first, whatever its case.
      ...((left ?? [to]).some((p) => !p.transfer_acct && sameName(p.name, from.name))
        ? []
        : [
            `If an import brings ${goes} again, Actual creates it again, unless a rule with ` +
              `imported_payee sets the payee to ${stays} (create_rule).`,
          ]),
    ],
  };
}
