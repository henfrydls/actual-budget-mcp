import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection, getInternal } from '../../connection.js';
import { accountPayees } from '../../utils/account-payee.js';
import { resolveDate } from '../../utils/dates.js';
import { describeError } from '../../utils/errors.js';
import { amountToCents, formatMoney } from '../../utils/money.js';
import { ambiguous, resolveByWholeName } from '../../utils/resolvers.js';
import { describeRule, loadRuleNames } from '../../utils/rule-describe.js';
import {
  FREQUENCIES,
  buildWhen,
  dayNotes,
  nextDateFrom,
  sameWhen,
  upcoming,
  type When,
  type WhenInput,
} from '../../utils/schedule-dates.js';
import { makeQueue } from '../../utils/serialize.js';
import { syncNow } from '../../utils/sync-clock.js';
import { transactionsQuery } from '../../utils/transaction-query.js';
import { amountOf, everyOf, type ScheduleRow } from '../read/get-schedules.js';

export interface SaveScheduleInput extends WhenInput {
  schedule?: string;
  name?: string;
  amount?: number;
  amount_max?: number;
  exact_amount?: boolean;
  account?: string;
  payee?: string;
  finished?: boolean;
  confirm?: boolean;
}

interface Condition {
  field: string;
  op: string;
  value: unknown;
}

type Payees = Awaited<ReturnType<typeof api.getPayees>>;
type Accounts = Awaited<ReturnType<typeof api.getAccounts>>;

/** What a schedule says, before or after the change. */
interface State {
  name: string | null;
  amount: ScheduleRow['amount'];
  amountOp?: string;
  date: When | null;
  next: string | null;
  account: string | null;
  payee: string | null;
  posts: boolean;
  finished: boolean;
}

/** One change at a time: two calls sent together would both find the name free. */
const queueScheduleSave = makeQueue();

const NOTHING = 'Nothing was saved.';

const DATE_FIELDS = ['date', 'frequency', 'interval', 'end_date', 'weekend'] as const;

/**
 * The engine's own orders, and not `api.createSchedule`.
 *
 * Measured on 26.12: the public one, given no payee or no account, stores the
 * text "undefined" or "null" in the rule, which then matches nothing. It also
 * refuses to finish a schedule. These take only the conditions there are.
 */
async function send(order: 'schedule/create' | 'schedule/update', args: object): Promise<string> {
  const run = getInternal().send as unknown as (name: string, args: object) => Promise<string>;
  return await run(order, args);
}

const label = (s: { id: string; name?: string | null }) =>
  s.name ? `"${s.name}"` : `(unnamed, ${s.id})`;

const sameName = (a: string | null | undefined, b: string) =>
  (a ?? '').trim().toLowerCase() === b.trim().toLowerCase();

/** The schedule to change. It never falls back on creating one. */
function findSchedule(schedules: ScheduleRow[], nameOrId: string): ScheduleRow {
  const wanted = nameOrId.trim();
  const byId = schedules.find((s) => s.id === wanted);
  if (byId) return byId;
  const named = schedules.filter((s) => sameName(s.name, wanted));
  if (named.length === 1) return named[0];
  if (named.length > 1) {
    throw new Error(
      `${ambiguous('schedule', wanted, named.map((s) => ({ id: s.id, name: s.name! }))).message} ` +
        NOTHING,
    );
  }
  throw new Error(
    `There is no schedule "${wanted}". ` +
      (schedules.length === 0
        ? 'This budget has none. '
        : `There are: ${schedules.map(label).join(', ')}. `) +
      `To create one, leave schedule out. ${NOTHING}`,
  );
}

/** The amount with the change in it, or null when it does not change. */
function changeAmount(
  current: Pick<ScheduleRow, 'amount' | 'amountOp'>,
  input: SaveScheduleInput,
): Condition | null {
  const { amount, amount_max: other, exact_amount: exact } = input;
  if (amount === undefined && other === undefined && exact === undefined) return null;
  if (other !== undefined) {
    if (amount === undefined || exact === true) {
      throw new Error(
        'amount_max is the other end of a range, so it needs amount and does not go with ' +
          `exact_amount. ${NOTHING}`,
      );
    }
    if (amount * other < 0) {
      throw new Error(
        `amount and amount_max need the same sign, negative for a payment. ${NOTHING}`,
      );
    }
    const [num1, num2] = [amountToCents(amount), amountToCents(other)].sort((a, b) => a - b);
    return { field: 'amount', op: 'isbetween', value: { num1, num2 } };
  }
  const value = amount === undefined ? current.amount : amountToCents(amount);
  if (typeof value !== 'number') {
    throw new Error(`exact_amount needs amount, because this schedule has no single one. ${NOTHING}`);
  }
  const isExact = exact ?? current.amountOp === 'is';
  return { field: 'amount', op: isExact ? 'is' : 'isapprox', value };
}

function findAccount(accounts: Accounts, nameOrId: string): string {
  const open = accounts.filter((a) => !a.closed);
  let id: string;
  try {
    id = resolveByWholeName(accounts, open, nameOrId.trim(), 'account');
  } catch (error) {
    throw new Error(`${describeError(error)} ${NOTHING}`);
  }
  if (!open.some((a) => a.id === id)) throw new Error(`That account is closed. ${NOTHING}`);
  return id;
}

/** A payee that exists, or the name of one to create. */
function findPayee(
  payees: Payees,
  accounts: Accounts,
  nameOrId: string,
): { id: string; note?: string } | { create: string } {
  const wanted = nameOrId.trim();
  const byId = payees.find((p) => p.id === wanted || p.transfer_acct === wanted);
  if (byId) return { id: byId.id };

  const named = payees.filter((p) => !p.transfer_acct && sameName(p.name, wanted));
  if (named.length > 1) throw new Error(`${ambiguous('payee', wanted, named).message} ${NOTHING}`);
  const { targets } = accountPayees(payees, accounts, wanted, [undefined]);
  const ids = targets.map((p) => `"${p.id}"`).join(' or ');
  if (named.length === 1) {
    return {
      id: named[0].id,
      ...(targets.length > 0
        ? {
            note:
              `"${named[0].name}" is both an ordinary payee and one of your accounts. This uses ` +
              `the ordinary payee. For a transfer to the account, pass payee: ${ids}.`,
          }
        : {}),
    };
  }
  if (targets.length > 0) {
    throw new Error(
      `"${wanted}" is one of your accounts, not a payee. For a transfer to it, pass payee: ` +
        `${ids}. ${NOTHING}`,
    );
  }
  if (/^[0-9a-f-]{36}$/i.test(wanted)) throw new Error(`No payee has the id ${wanted}. ${NOTHING}`);
  return { create: wanted };
}

/**
 * The categories whose template names this schedule, which a rename would break.
 *
 * One made in the app keeps the id beside the name and goes by the id, so a
 * rename does not touch it. The engine ignores the notes of those categories.
 */
async function templatesUsing(name: string): Promise<string[]> {
  const rows = async (table: string, fields: string[]) =>
    ((await api.runQuery(api.q(table).select(fields) as never)) as { data?: unknown[] }).data ?? [];
  const notes = new Map(
    ((await rows('notes', ['id', 'note'])) as Array<{ id: string; note: string | null }>).map(
      (n) => [n.id, n.note ?? ''],
    ),
  );
  const line = /^\s*#template(?:-\d+)?\s+schedule\s+(?:full\s+)?(.+?)\s*(?:\[.*\])?\s*$/i;
  const uses = (id: string, goal: string | null, source?: string) => {
    if (source !== 'ui' && (notes.get(id) ?? '').split('\n').some((l) => line.exec(l)?.[1] === name)) return true;
    try {
      const templates = JSON.parse(goal ?? '[]') as Array<{
        type?: string;
        name?: string;
        scheduleId?: string;
      }>;
      return templates.some((t) => t.type === 'schedule' && !t.scheduleId && t.name === name);
    } catch {
      return false;
    }
  };
  const categories = (await rows('categories', ['id', 'name', 'goal_def', 'template_settings'])) as Array<{
    id: string;
    name: string;
    goal_def: string | null;
    template_settings: { source?: string } | null;
  }>;
  return categories
    .filter((c) => uses(c.id, c.goal_def, c.template_settings?.source))
    .map((c) => c.name);
}

/**
 * The transactions Actual creates by itself as soon as it syncs, in words.
 *
 * Measured: a schedule that posts by itself, and is due today or before,
 * makes its transaction on the next sync, and saving one lets that run again
 * on the same day. It needs an open account.
 */
async function postsNow(state: State, id: string, accounts: Accounts, today: string) {
  const { next, date, amount } = state;
  const account = accounts.find((a) => a.id === state.account && !a.closed);
  if (!state.posts || state.finished || !next || next > today || !date || !account) return null;
  const linked = (await api.runQuery(
    transactionsQuery('all')
      .filter({ $and: [{ schedule: id }, { date: { $gte: next } }] })
      .select(['id']) as never,
  )) as { data?: unknown[] };
  const due =
    typeof date === 'string'
      ? [next]
      : [
          ...new Set([
            next,
            ...((await api.getScheduleDates(date as never, { start: next, end: today })) as string[]),
          ]),
        ];
  const days = linked.data?.length ? due.slice(1) : due;
  if (days.length === 0) return null;
  // A range is posted at its middle, which is what the engine does.
  const cents =
    typeof amount === 'object' && amount !== null
      ? Math.round((amount.num1 + amount.num2) / 2)
      : (amount ?? 0);
  return (
    `This schedule posts by itself and is due, so Actual creates ${days.length === 1 ? 'a transaction' : `${days.length} transactions`} ` +
    `of ${formatMoney(cents)} in ${account.name}, dated ${days.join(', ')}.`
  );
}

/** The lines that describe a schedule, by what each is about. */
async function describe(
  state: State,
  payees: Payees,
  accounts: Accounts,
  today: string,
  newPayee?: string,
): Promise<Map<string, string>> {
  const payee = payees.find((p) => p.id === state.payee);
  const cents = typeof state.amount === 'object' ? state.amount?.num1 : state.amount;
  const lines = new Map<string, string>();
  lines.set('Name', state.name ?? '(unnamed)');
  lines.set(
    'Amount',
    amountOf({ amount: state.amount, amountOp: state.amountOp }) +
      (cents ? (cents < 0 ? ', money out' : ', money in') : ''),
  );
  lines.set('Date', typeof state.date === 'string' ? `once, on ${state.date}` : (everyOf(state as Pick<ScheduleRow, 'date'>) ?? '(none)'));
  lines.set(
    'Account',
    state.account === null
      ? '(any)'
      : (accounts.find((a) => a.id === state.account)?.name ?? '(closed or deleted)'),
  );
  lines.set(
    'Payee',
    newPayee !== undefined
      ? `${newPayee} (new, created with this)`
      : state.payee === null
        ? '(any)'
        : payee === undefined
          ? '(deleted)'
          : payee.transfer_acct
            ? `transfer: ${payee.name}`
            : payee.name,
  );
  const later = state.date === null ? [] : await upcoming(state.date, today, 3);
  const { next } = state;
  const dates = next === null ? later : [next, ...later.filter((day) => day > next)];
  lines.set(
    'Next dates',
    state.finished ? 'none, it is finished' : dates.slice(0, 3).join(', ') || '(none)',
  );
  lines.set('Posts by itself', state.posts ? 'yes' : 'no');
  return lines;
}

function stateOf(row: ScheduleRow): State {
  return {
    name: row.name ?? null,
    amount: row.amount,
    amountOp: row.amountOp,
    date: (row.date ?? null) as When | null,
    next: row.next_date ?? null,
    account: row.account ?? null,
    payee: row.payee ?? null,
    posts: row.posts_transaction === true,
    finished: row.completed === true,
  };
}

const NEW: State = {
  name: null,
  amount: null,
  date: null,
  next: null,
  account: null,
  payee: null,
  posts: false,
  finished: false,
};

/** Refuse what no budget could make right, before reading one. */
function checkInput(input: SaveScheduleInput): void {
  const { schedule, confirm: _confirm, finished, ...fields } = input;
  for (const field of ['schedule', 'name', 'account', 'payee', 'date', 'end_date'] as const) {
    if (input[field] !== undefined && input[field].trim() === '') {
      throw new Error(
        `${field} cannot be blank. ` +
          (field === 'account' || field === 'payee'
            ? `To take it off a schedule, use Actual. ${NOTHING}`
            : NOTHING),
      );
    }
  }
  const given = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (schedule === undefined) {
    if (finished !== undefined) {
      throw new Error(`finished needs schedule, the name or ID of the one it is about. ${NOTHING}`);
    }
    const missing = (['name', 'amount', 'date'] as const).filter((f) => input[f] === undefined);
    if (missing.length > 0) {
      throw new Error(
        `A new schedule needs ${missing.join(' and ')}. To change one that exists, pass schedule. ` +
          NOTHING,
      );
    }
  } else if (given.length === 0 && finished === undefined) {
    throw new Error(`No changes given. Pass at least one part of the schedule to change. ${NOTHING}`);
  }
  if (finished === true && given.length > 0) {
    throw new Error(
      `finished: true goes on its own, without ${given.map(([field]) => field).join(', ')}. ${NOTHING}`,
    );
  }
}

/**
 * Create a schedule, or change, finish or restart one (#297).
 *
 * One tool for all of it, so the reply always starts by saying which of the
 * two it is: leaving `schedule` out by mistake would make a second one.
 */
export async function saveScheduleFromInput(input: SaveScheduleInput): Promise<string[]> {
  checkInput(input);
  await ensureConnection();

  const list = async () => (await api.getSchedules()) as unknown as ScheduleRow[];
  const schedules = await list();
  const accounts = await api.getAccounts();
  const payees = await api.getPayees();
  const today = resolveDate('today');

  const row = input.schedule === undefined ? null : findSchedule(schedules, input.schedule);
  const before = row ? stateOf(row) : NEW;
  const after: State = { ...before };
  const conditions: Condition[] = [];
  const notes: string[] = [];

  const name = input.name?.trim();
  if (name !== undefined && name !== before.name) {
    const taken = schedules.find((s) => s.id !== row?.id && sameName(s.name, name));
    if (taken) {
      throw new Error(
        `There is already a schedule ${label(taken)}${taken.completed ? ', which is finished' : ''}. ` +
          `To change it, pass schedule: "${taken.id}". ${NOTHING}`,
      );
    }
    after.name = name;
  }

  const amount = changeAmount(before, input);
  if (
    amount &&
    (amount.op !== before.amountOp || JSON.stringify(amount.value) !== JSON.stringify(before.amount))
  ) {
    conditions.push(amount);
    after.amount = amount.value as State['amount'];
    after.amountOp = amount.op;
  }

  if (input.account !== undefined) {
    const id = findAccount(accounts, input.account);
    if (id !== before.account) {
      conditions.push({ field: 'account', op: 'is', value: id });
      after.account = id;
    }
  }

  let newPayee: string | undefined;
  if (input.payee !== undefined) {
    const found = findPayee(payees, accounts, input.payee);
    if ('create' in found) newPayee = found.create;
    else {
      if (found.note) notes.push(found.note);
      if (found.id !== before.payee) {
        conditions.push({ field: 'payee', op: 'is', value: found.id });
        after.payee = found.id;
      }
    }
  }
  const transferTo = newPayee ? null : payees.find((p) => p.id === after.payee)?.transfer_acct;
  if (transferTo && (after.account !== before.account || after.payee !== before.payee)) {
    if (transferTo === after.account) {
      throw new Error(`A transfer cannot go to the account it comes from. ${NOTHING}`);
    }
    if (!accounts.some((a) => a.id === transferTo && !a.closed)) {
      throw new Error(`The account of that transfer is closed. ${NOTHING}`);
    }
  }

  if (DATE_FIELDS.some((field) => input[field] !== undefined)) {
    after.date = await buildWhen(before.date, before.next, input, today);
  }
  const newDate = !sameWhen(before.date, after.date);
  if (newDate) {
    const rule = row && (await api.getRules()).find((r) => r.id === row.rule);
    const op = rule?.conditions.find((c) => c.field === 'date')?.op ?? 'isapprox';
    conditions.push({ field: 'date', op, value: after.date });
  }

  const restart = input.finished === false && before.finished;
  if (input.finished !== undefined) after.finished = input.finished;
  // Actual works the next date out again for these three and for nothing else.
  if (newDate || restart || after.account !== before.account) {
    const next = after.date === null ? undefined : await nextDateFrom(after.date, today);
    if (next === undefined && (newDate || restart)) {
      throw new Error(
        'No date is left from today on with that. Pass a later ' +
          `${typeof after.date === 'string' ? 'date' : 'date or end_date'}, or finish the schedule ` +
          `with finished: true. ${NOTHING}`,
      );
    }
    after.next = next ?? before.next;
  }

  if (
    row &&
    conditions.length === 0 &&
    newPayee === undefined &&
    after.name === before.name &&
    after.finished === before.finished
  ) {
    return [`The schedule ${label(row)} already is like this. ${NOTHING}`, ...asNotes(notes)];
  }

  if (newDate && after.date) notes.push(...dayNotes(after.date));
  if (!row) {
    if (after.payee === null && newPayee === undefined) {
      notes.push(
        'It has no payee, so Actual links to it any transaction ' +
          `${after.account === null ? '' : 'of that account '}with a similar amount and date.`,
      );
    } else {
      const twins = schedules.filter(
        (s) =>
          !s.completed &&
          newPayee === undefined &&
          (s.payee ?? null) === after.payee &&
          (s.account ?? null) === after.account,
      );
      for (const twin of twins) {
        notes.push(
          `There is already an active schedule with this payee and account: ${label(twin)}, ` +
            `${amountOf(twin)}, next ${twin.next_date ?? '(none)'}. To change that one instead, ` +
            `pass schedule: "${twin.id}".`,
        );
      }
    }
  } else {
    if (before.name && after.name !== before.name) {
      const used = await templatesUsing(before.name);
      if (used.length > 0) {
        notes.push(
          `The budget template of ${used.join(', ')} uses the name "${before.name}" and stops ` +
            'working until it has the new one. Change it in Actual.',
        );
      }
    }
    if (after.finished && !before.finished) {
      notes.push('Transactions already linked to it stay linked. New ones are not linked to it.');
      const rule = (await api.getRules()).find((r) => r.id === row.rule);
      const others = (rule?.actions ?? []).filter((a) => (a as { op: string }).op !== 'link-schedule');
      if (rule && others.length > 0) {
        const { actions } = describeRule({ ...rule, actions: others } as never, await loadRuleNames());
        notes.push(`Its rule stops doing this too: ${actions.map((a) => a.trim()).join('; ')}.`);
      }
    } else if (after.finished) {
      notes.push('It is finished and stays finished. To start it again, pass finished: false.');
    }
    const posting = await postsNow(after, row.id, accounts, today);
    if (posting) notes.push(posting);
  }

  if (!input.confirm) {
    const now = await describe(after, payees, accounts, today, newPayee);
    const was = row ? await describe(before, payees, accounts, today) : null;
    const always = new Set(['Next dates', 'Posts by itself']);
    const lines = [...now]
      .filter(([key, text]) => was === null || always.has(key) || was.get(key) !== text)
      .map(([key, text]) =>
        was === null || was.get(key) === text
          ? `  ${key}: ${text}`
          : `  ${key}: ${was.get(key)} → ${text}`,
      );
    return [
      row
        ? `Change to the existing schedule ${label(row)}. Nothing was saved yet:`
        : `NEW schedule "${name}". Nothing was saved yet:`,
      ...lines,
      ...asNotes(notes),
      '',
      `To ${row ? 'apply' : 'create'} it, call again with the same arguments and confirm: true.`,
    ];
  }

  if (newPayee !== undefined) {
    const id = await api.createPayee({ name: newPayee });
    conditions.push({ field: 'payee', op: 'is', value: id });
  }
  let id: string;
  try {
    if (row) {
      id = row.id;
      await send('schedule/update', {
        schedule: {
          id,
          ...(after.name === before.name ? {} : { name: after.name }),
          ...(after.finished === before.finished ? {} : { completed: after.finished }),
        },
        ...(conditions.length > 0 ? { conditions } : {}),
        ...(restart ? { resetNextDate: true } : {}),
      });
    } else {
      id = await send('schedule/create', { schedule: { name, posts_transaction: false }, conditions });
    }
  } catch (error) {
    if (newPayee === undefined) throw error;
    throw new Error(
      `${describeError(error)} The schedule was not saved, but the payee "${newPayee}" was created.`,
    );
  }
  await syncNow();

  // From the budget, so the reply says what was saved and not what was asked.
  const saved = (await list()).find((s) => s.id === id);
  const done = row ? 'Schedule updated' : 'New schedule created';
  if (!saved) return [`${done}, but it could not be read back. get_schedules shows it.`, `  ID: ${id}`];
  const shown = await describe(stateOf(saved), await api.getPayees(), accounts, today);
  return [
    `${done}:`,
    ...[...shown].map(([key, text]) => `  ${key}: ${text}`),
    `  ID: ${id}`,
    ...asNotes(notes),
  ];
}

const asNotes = (notes: string[]) => (notes.length === 0 ? [] : ['', ...notes]);

export function registerSaveSchedule(server: Registrar): void {
  server.tool(
    'save_schedule',
    'Create a scheduled payment, or change, finish or restart one with schedule. The first call ' +
      'shows the next dates and what would change, and confirm: true applies it.',
    {
      schedule: z
        .string()
        .optional()
        .describe('Name or ID of the schedule to change. Leave it out to create one'),
      name: z.string().optional().describe('Name, or new name'),
      amount: z.number().optional().describe('Negative for a payment, positive for income'),
      amount_max: z.number().optional().describe('With amount: the other end of a range'),
      exact_amount: z
        .boolean()
        .optional()
        .describe('Only match this exact amount. By default a similar one counts'),
      date: z.string().optional().describe('Next date (YYYY-MM-DD or "today")'),
      frequency: z.enum(FREQUENCIES).optional().describe('"once" by default'),
      interval: z.number().optional().describe('2 with weekly is every 2 weeks'),
      end_date: z.string().optional().describe('Last date, or "never"'),
      weekend: z
        .enum(['keep', 'before', 'after'])
        .optional()
        .describe('Move a date on a weekend to the Friday before or the Monday after'),
      account: z.string().optional().describe('Account name or ID'),
      payee: z
        .string()
        .optional()
        .describe("Payee name or ID, or the ID of an account's payee for a transfer"),
      finished: z.boolean().optional().describe('true ends it, false starts it again'),
      confirm: z.boolean().optional().describe('Apply what was previewed'),
    },
    { title: 'Create or edit schedule', readOnlyHint: false },
    async (input) => {
      try {
        const lines = await queueScheduleSave(() => saveScheduleFromInput(input));
        return { content: [{ type: 'text', text: lines.join('\n') }] };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `Error: ${describeError(error)}` }],
          isError: true,
        };
      }
    },
  );
}
