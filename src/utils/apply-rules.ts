import { createHash } from 'node:crypto';
import * as api from '@actual-app/api';
import { ensureConnection, getInternal } from '../connection.js';
import { resolveDate } from './dates.js';
import { formatTable } from './formatters.js';
import { formatMoney } from './money.js';
import { resolveAccountId } from './resolvers.js';
import { describeRule, loadRuleNames } from './rule-describe.js';
import { ruleTest, type RuleCondition } from './rule-match.js';
import { transactionsQuery } from './transaction-query.js';
import { MAX_ROWS, count, writeRows, type UpdateManyOutcome } from './update-many.js';

export interface ApplyRulesInput {
  /** The id of one rule, or "all". */
  rules: string;
  transaction_ids?: string[];
  account?: string;
  start_date?: string;
  end_date?: string;
  confirm?: boolean;
  preview_code?: string;
}

interface Action {
  op: string;
  field?: string;
  value?: unknown;
  options?: { template?: unknown; formula?: unknown; splitIndex?: unknown } | null;
}

interface Rule {
  id: string;
  stage: string | null;
  conditionsOp: string;
  conditions: RuleCondition[];
  actions: Action[];
}

/** A transaction as Actual stores it, every column. */
interface Row extends Record<string, unknown> {
  id: string;
  account: string;
  date: string;
  amount: number;
  payee: string | null;
  category: string | null;
  notes: string | null;
  cleared: boolean;
}

/** The four fields this writes, and only the ones that change. */
type Updates = Partial<Pick<Row, 'payee' | 'category' | 'notes' | 'cleared'>>;

const KEYS = ['payee', 'category', 'notes', 'cleared'] as const;
const LABELS = { payee: 'Payee', category: 'Category', notes: 'Notes', cleared: 'Cleared' };
const NOTHING = 'Nothing was updated.';

/** How many ids each reason lists before it says how many more there are. */
const LISTED = 20;

/** What the names and the checks need from the budget, read once. */
interface Budget {
  payees: Map<string, { name: string; transfer_acct?: string | null }>;
  categories: Map<string, { name: string; group: string }>;
  accounts: Map<string, string>;
  rules: Rule[];
  /** The rules that belong to a schedule. */
  scheduled: Set<string>;
}

async function readBudget(): Promise<Budget> {
  const rules = (await api.getRules()) as unknown as Rule[];
  const schedules = (await api.getSchedules()) as Array<{ rule?: string }>;
  const categories = (await api.getCategories()).filter((c) => 'group_id' in c);
  return {
    payees: new Map((await api.getPayees()).map((p) => [p.id, p])),
    categories: new Map(
      categories.map((c) => [c.id, { name: c.name, group: (c as { group_id: string }).group_id }]),
    ),
    accounts: new Map((await api.getAccounts()).map((a) => [a.id, a.name])),
    rules,
    scheduled: new Set([
      ...schedules.flatMap((s) => (s.rule ? [s.rule] : [])),
      ...rules.filter((r) => r.actions.some((a) => a.op === 'link-schedule')).map((r) => r.id),
    ]),
  };
}

/** The payee Actual finds for a name: whole, in any case, and never an account's. */
function payeeCalled(budget: Budget, name: string): string | undefined {
  for (const [id, payee] of budget.payees) {
    if (!payee.transfer_acct && payee.name.toLowerCase() === name.toLowerCase()) return id;
  }
  return undefined;
}

const isWritten = (action: Action) => Boolean(action.options?.template || action.options?.formula);

/**
 * Refuse the rules that Actual cannot work out without writing.
 *
 * Measured: a rule that sets payee_name to a name no payee has creates that
 * payee while the result is being calculated, so a preview would leave it in
 * the budget. Every one of them is named, so they can be put right together.
 */
function requireNoNewPayee(budget: Budget, rules: Rule[], all: boolean): void {
  const lines = rules.flatMap((rule) =>
    rule.actions
      .filter((action) => action.op === 'set' && action.field === 'payee_name')
      .flatMap((action) => {
        if (isWritten(action)) {
          return [
            `  ${rule.id} takes payee_name from a template or a formula. Change it to one payee.`,
          ];
        }
        const name = String(action.value ?? '');
        if (name === '' || payeeCalled(budget, name) !== undefined) return [];
        return [
          `  ${rule.id} sets payee_name to ${JSON.stringify(name)}, and there is no payee with ` +
            'that name. Create the payee, or change the rule.',
        ];
      }),
  );
  if (lines.length === 0) return;
  throw new Error(
    'Actual would create a payee just by working out what these rules do, so nothing was ' +
      `calculated or updated:\n${lines.join('\n')}` +
      (all ? '\nAny other rule can still be applied on its own, by passing its id.' : ''),
  );
}

/** What one rule sets, or an error with the reason it cannot be applied here. */
function valuesOf(rule: Rule, budget: Budget): Updates {
  const refuse = (why: string) => new Error(`Rule ${rule.id} ${why}. ${NOTHING}`);
  if (budget.scheduled.has(rule.id)) {
    throw refuse('belongs to a schedule, and applying it would link transactions to that schedule');
  }
  const values: Updates = {};
  for (const action of rule.actions) {
    const field = action.field ?? '';
    if (action.op === 'append-notes' || action.op === 'prepend-notes') {
      throw refuse('adds text to the notes, and would add it again every time it is applied');
    }
    if (action.op === 'delete-transaction') throw refuse('deletes transactions');
    if (action.op !== 'set' || action.options?.splitIndex) {
      throw refuse('splits transactions, or does something else that is not setting a field');
    }
    if (isWritten(action)) throw refuse(`takes ${field} from a template or a formula`);
    if (field === 'payee_name') {
      const name = String(action.value ?? '');
      values.payee = name === '' ? null : payeeCalled(budget, name)!;
    } else if ((KEYS as readonly string[]).includes(field)) {
      Object.assign(values, { [field]: action.value ?? null });
    } else {
      throw refuse(`sets ${field}, and only payee, category, notes and cleared are applied here`);
    }
  }
  const problem = valueProblem(values, budget);
  if (problem) throw refuse(problem);
  return values;
}

/** Why these values must not be written, or null. */
function valueProblem(values: Updates, budget: Budget): string | null {
  if (values.payee) {
    const payee = budget.payees.get(values.payee);
    if (!payee) return 'sets a payee that is not in the budget';
    if (payee.transfer_acct) {
      return 'sets one of your accounts as the payee, which would turn transactions into transfers';
    }
  }
  if (values.category && !budget.categories.has(values.category)) {
    return 'sets a category that is not in the budget';
  }
  if (values.cleared !== undefined && typeof values.cleared !== 'boolean') {
    return 'sets cleared to something that is not true or false';
  }
  return null;
}

/** What the rules would do to a row, or why it is left alone. */
type Verdict = { updates: Updates } | { skip: string };

const same = (a: unknown, b: unknown) => (a ?? '') === (b ?? '');

function changesOf(row: Row, values: Partial<Row>): Updates {
  const updates: Record<string, unknown> = {};
  for (const key of KEYS) {
    if (key in values && !same(values[key], row[key])) updates[key] = values[key] ?? null;
  }
  return updates as Updates;
}

/** The rows no rule is applied to, whatever the rule says. */
function untouchable(row: Row, budget: Budget): string | null {
  if (row.is_parent || row.is_child) return 'part of a split transaction, or the split itself';
  if (row.transfer_id) return 'a transfer';
  // Any write to one of these makes Actual create the matching row.
  if (row.payee && budget.payees.get(row.payee)?.transfer_acct) {
    return 'has one of your accounts as its payee and no matching transaction';
  }
  if (row.reconciled) return 'reconciled';
  if (row.schedule) return 'belongs to a schedule';
  return null;
}

/** Everything else a rule can write, with how to say it. */
const OTHER_FIELDS: Array<[string, string]> = [
  ['tombstone', 'delete it'],
  ['is_parent', 'split it'],
  ['schedule', 'link it to a schedule'],
  ['amount', 'change its amount'],
  ['date', 'change its date'],
  ['account', 'move it to another account'],
  ['imported_payee', 'change its imported payee'],
  ['reconciled', 'change whether it is reconciled'],
];

const plain = (value: unknown) => (typeof value === 'boolean' ? Number(value) : (value ?? null));

/**
 * What all the rules together would do to a row.
 *
 * Actual works it out, in its own order and with each rule seeing what the
 * ones before it did, and saves nothing. A row whose result holds anything
 * this does not write is left alone whole: applying the other half would give
 * it a state that no import gives.
 */
async function runAll(row: Row, budget: Budget): Promise<Verdict | null> {
  const run = async (transaction: Row) =>
    (await getInternal().send('rules-run' as never, { transaction } as never)) as Row;
  const result = await run(row);
  const other = OTHER_FIELDS.find(
    ([field]) => field in result && plain(result[field]) !== plain(row[field]),
  );
  const updates = changesOf(row, result);
  if (!other && Object.keys(updates).length === 0) return null;

  const fixed = untouchable(row, budget);
  if (fixed) return { skip: fixed };
  if (other) return { skip: `a rule would ${other[1]}, which is not done here` };
  const problem = valueProblem(updates, budget);
  if (problem) return { skip: `a rule ${problem}` };
  const added = budget.rules.some((rule) =>
    rule.actions.some((action) => {
      const text = String(action.value ?? '');
      if (updates.notes === undefined || text === '') return false;
      if (action.op === 'append-notes') return String(updates.notes).endsWith(text);
      return action.op === 'prepend-notes' && String(updates.notes).startsWith(text);
    }),
  );
  if (added) return { skip: 'a rule would add text to its notes, and again every time' };
  // Applying the rules has to be something that can be done twice. A template
  // that adds to what is there, or two rules that undo each other, is not.
  const again = changesOf({ ...row, ...updates }, await run({ ...row, ...updates }));
  if (Object.keys(again).length > 0) {
    return { skip: 'the rules would change it again every time they are applied' };
  }
  return { updates };
}

async function readRows(input: ApplyRulesInput): Promise<{ rows: Row[]; filter: string }> {
  const ids = input.transaction_ids && [...new Set(input.transaction_ids.map((id) => id.trim()))];
  const ranged = [input.account, input.start_date, input.end_date].some((v) => v !== undefined);
  if (ids?.length ? ranged : !ranged) {
    throw new Error(
      'Choose the transactions with transaction_ids, or with account and/or start_date and ' +
        `end_date${ids?.length ? ', not both' : ''}. ${NOTHING}`,
    );
  }
  if (input.end_date !== undefined && input.start_date === undefined) {
    throw new Error(`end_date needs a start_date. ${NOTHING}`);
  }

  const filters: Record<string, unknown>[] = [];
  const said: string[] = [];
  if (ids?.length) {
    filters.push({ id: { $oneof: ids } });
    said.push(`${ids.length} by id`);
  }
  if (input.account !== undefined) {
    const id = await resolveAccountId(input.account);
    filters.push({ account: id });
    said.push(`account ${(await api.getAccounts()).find((a) => a.id === id)?.name ?? id}`);
  }
  if (input.start_date !== undefined) {
    const from = resolveDate(input.start_date);
    const to = input.end_date === undefined ? undefined : resolveDate(input.end_date);
    if (to !== undefined && to < from) {
      throw new Error(`end_date ${to} is before start_date ${from}. ${NOTHING}`);
    }
    filters.push({ date: { $gte: from } }, ...(to ? [{ date: { $lte: to } }] : []));
    said.push(to ? `from ${from} to ${to}` : `from ${from} on`);
  }

  const { data } = (await api.runQuery(
    transactionsQuery('all').filter({ $and: filters }).select('*').orderBy(['date', 'id']),
  )) as { data: Row[] };
  const missing = (ids ?? []).filter((id) => !data.some((row) => row.id === id));
  if (missing.length > 0) {
    throw new Error(
      `${NOTHING} Not in this budget:\n${missing.map((id) => `  ${id}`).join('\n')}`,
    );
  }
  return { rows: data, filter: said.join(', ') };
}

/**
 * Ties a confirmation to what the preview showed of each row: the values it
 * would get, the ones they replace, and what identifies it. Without the
 * current values, a category put there by hand after the preview would be
 * replaced by a confirmation that never showed it.
 */
function codeOf(pending: Array<{ row: Row; updates: Updates }>): string {
  const content = pending
    .map(({ row, updates }) => [
      row.id,
      row.date,
      row.account,
      row.payee,
      row.amount,
      ...KEYS.map((key) => (key in updates ? [row[key], updates[key]] : null)),
    ])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, 10);
}

/**
 * Apply saved rules to transactions that are already there (#301).
 *
 * The first call only shows what would change, with a code. The one with
 * `confirm` works everything out again, and writes only if the code is the
 * one for what it found: a transaction added, or a rule changed, in between
 * gets a new preview instead.
 */
export async function applyRules(input: ApplyRulesInput): Promise<UpdateManyOutcome> {
  await ensureConnection();
  const all = input.rules.trim().toLowerCase() === 'all';
  const { rows, filter } = await readRows(input);
  const budget = await readBudget();
  const rule = all ? undefined : budget.rules.find((r) => r.id === input.rules.trim());
  if (!all && !rule) {
    throw new Error(`There is no rule with id ${input.rules}. Pass a rule's id, or "all". ${NOTHING}`);
  }

  requireNoNewPayee(budget, rule ? [rule] : budget.rules, all);
  const judge = rule ? judgeOne(rule, budget) : (row: Row) => runAll(row, budget);

  const pending: Array<{ row: Row; updates: Updates }> = [];
  const skipped = new Map<string, string[]>();
  for (const row of rows) {
    const verdict = await judge(row);
    if (verdict === null) continue;
    if ('skip' in verdict) {
      skipped.set(verdict.skip, [...(skipped.get(verdict.skip) ?? []), row.id]);
    } else {
      pending.push({ row, updates: verdict.updates });
    }
    if (pending.length > MAX_ROWS) {
      throw new Error(
        `More than ${MAX_ROWS} transactions would change, which is the most one call takes. ` +
          `Choose fewer, with a shorter range of dates or one account. ${NOTHING}`,
      );
    }
  }

  const heading = [
    `Transactions: ${filter}`,
    ...(rule ? await describeOne(rule) : [`Rules: all ${budget.rules.length}`]),
  ];
  const left = describeSkipped(skipped);
  if (pending.length === 0) {
    return {
      failed: false,
      lines: [
        `Nothing to update: ${rule ? 'the rule' : 'the rules'} would change none of these.`,
        ...heading,
        ...left,
      ],
    };
  }

  const code = codeOf(pending);
  const replaced = describeReplaced(pending);
  if (!input.confirm || input.preview_code?.trim() !== code) {
    const why = !input.confirm
      ? 'Nothing was updated yet.'
      : input.preview_code === undefined
        ? 'Nothing was updated: confirm needs the preview_code below.'
        : 'Nothing was updated: what would change is not what that preview_code was for.';
    return {
      failed: Boolean(input.confirm),
      lines: [
        `${why} This would change ${count(pending.length)}:`,
        ...heading,
        '',
        table(pending, budget),
        '',
        ...(replaced.length > 0 ? [...replaced, ''] : []),
        ...(left.length > 0 ? [...left, ''] : []),
        `To apply it, call again with the same arguments, confirm: true and preview_code: "${code}".`,
      ],
    };
  }

  return await writeRows(
    pending.map(({ row, updates }) => ({ id: row.id, updates })),
    {
      summary: [...heading, ...left],
      already: 0,
      again: 'Call again without confirm to see what is left.',
    },
  );
}

function judgeOne(rule: Rule, budget: Budget): (row: Row) => Promise<Verdict | null> {
  const values = valuesOf(rule, budget);
  const built = ruleTest(rule);
  if ('unknown' in built) {
    const { field, op } = built.unknown;
    throw new Error(
      `Rule ${rule.id} has a condition that cannot be checked for one rule on its own ` +
        `(${field} ${op}). Actual can check it with apply_rules: "all". ${NOTHING}`,
    );
  }
  return async (row) => {
    const category = row.category ? budget.categories.get(row.category) : undefined;
    const seen = {
      ...row,
      payee_name: row.payee ? budget.payees.get(row.payee)?.name : undefined,
      ...(category ? { category_group: category.group } : {}),
    };
    if (!built.test(seen)) return null;
    const updates = changesOf(row, values);
    if (Object.keys(updates).length === 0) return null;
    const fixed = untouchable(row, budget);
    return fixed ? { skip: fixed } : { updates };
  };
}

async function describeOne(rule: Rule): Promise<string[]> {
  const described = describeRule(rule, await loadRuleNames());
  return [`Rule: ${rule.id}`, ...described.conditions, ...described.actions];
}

function describeSkipped(skipped: Map<string, string[]>): string[] {
  if (skipped.size === 0) return [];
  return [
    'Left as they are, though a rule would change them:',
    ...[...skipped].flatMap(([why, ids]) => [
      `  ${count(ids.length)}: ${why}.`,
      ...ids.slice(0, LISTED).map((id) => `    ${id}`),
      ...(ids.length > LISTED ? [`    and ${ids.length - LISTED} more`] : []),
    ]),
  ];
}

/** The values a confirmation would lose, which a long table does not make plain. */
function describeReplaced(pending: Array<{ row: Row; updates: Updates }>): string[] {
  const kinds = [
    ['category', 'a category'],
    ['payee', 'a payee'],
    ['notes', 'notes'],
  ] as const;
  return kinds.flatMap(([key, what]) => {
    const n = pending.filter(({ row, updates }) => key in updates && row[key]).length;
    if (n === 0) return [];
    return [
      `${n} of them already ${n === 1 ? 'has' : 'have'} ${what}, which would be replaced.`,
    ];
  });
}

function table(pending: Array<{ row: Row; updates: Updates }>, budget: Budget): string {
  const say = (key: (typeof KEYS)[number], value: unknown): string => {
    if (key === 'cleared') return value ? 'yes' : 'no';
    if (value === null || value === undefined || value === '') return 'none';
    const id = String(value);
    if (key === 'payee') return budget.payees.get(id)?.name ?? id;
    return key === 'category' ? (budget.categories.get(id)?.name ?? id) : id;
  };
  const used = KEYS.filter((key) => pending.some(({ updates }) => key in updates));
  return formatTable(
    ['transaction_id', 'Date', 'Account', 'Payee', 'Amount', ...used.map((k) => `${LABELS[k]} (change)`)],
    pending.map(({ row, updates }) => [
      row.id,
      row.date,
      budget.accounts.get(row.account) ?? row.account,
      row.payee ? say('payee', row.payee) : '',
      formatMoney(row.amount),
      ...used.map((k) => (k in updates ? `${say(k, row[k])} → ${say(k, updates[k])}` : '')),
    ]),
    ['left', 'left', 'left', 'left', 'right', ...used.map(() => 'left' as const)],
  );
}
