import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('../../../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../connection.js')>()),
  ensureConnection: vi.fn().mockResolvedValue(undefined),
  getInternal: () => testInternal(),
}));

import {
  api,
  createFreshBudget,
  initTestEngine,
  shutdownTestEngine,
  testInternal,
} from './actual-engine.js';
import { formatDate } from '../../../utils/dates.js';
import { buildWhen, dayNotes, upcoming } from '../../../utils/schedule-dates.js';
import { registerDeleteRule } from '../../write/delete-rule.js';
import { registerSaveSchedule } from '../../write/save-schedule.js';
import { registerUpdateRule } from '../../write/update-rule.js';
import type { ScheduleRow } from '../../read/get-schedules.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';

type Handler = (args: unknown) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
type Rule = {
  id: string;
  conditions: Array<{ field: string; op: string; value: unknown }>;
  actions: Array<{ op: string; field?: string; value: unknown }>;
};

/** A day some days from today. */
const day = (offset: number) => {
  const now = new Date();
  return formatDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset));
};
const YEAR = new Date().getFullYear() + 1;

/** Creating and changing schedules, against the engine (#297). */
describe.skipIf(skip)('save_schedule', () => {
  const handlers: Record<string, Handler> = {};
  let checking = '';
  let savings = '';
  let landlord = '';
  let food = '';

  const call = async (tool: string, args: object) => {
    const reply = await handlers[tool](args);
    return { text: reply.content[0].text, isError: Boolean(reply.isError) };
  };
  const send = (order: string, args?: object) =>
    testInternal().send(order as never, args as never) as Promise<unknown>;
  const all = async () => (await api.getSchedules()) as unknown as ScheduleRow[];
  const get = async (name: string) => (await all()).find((s) => s.name === name)!;
  const ruleOf = async (name: string) => {
    const { rule } = await get(name);
    return ((await api.getRules()) as unknown as Rule[]).find((r) => r.id === rule)!;
  };
  /** Everything a refusal or a preview has to leave alone. */
  const everything = async () => [await all(), await api.getRules(), await api.getPayees()];
  const save = async (args: object) => {
    const reply = await call('save_schedule', { ...args, confirm: true });
    expect(reply.isError, reply.text).toBe(false);
    return reply.text;
  };
  const preview = async (args: object) => {
    const before = await everything();
    const reply = await call('save_schedule', args);
    expect(reply.isError, reply.text).toBe(false);
    expect(await everything()).toEqual(before);
    return reply.text;
  };
  const refused = async (args: object, why: RegExp) => {
    const before = await everything();
    for (const confirm of [undefined, true]) {
      const reply = await call('save_schedule', { ...args, confirm });
      expect(reply.isError, reply.text).toBe(true);
      expect(reply.text).toMatch(why);
      expect(reply.text).toMatch(/Nothing was saved/);
    }
    expect(await everything()).toEqual(before);
  };
  const rent = (extra: object = {}) =>
    save({
      name: 'Rent',
      amount: -500,
      date: `${YEAR}-03-05`,
      frequency: 'monthly',
      account: 'Checking',
      payee: 'Landlord',
      ...extra,
    });
  /** One made by hand, for the shapes this tool does not write. */
  const raw = (name: string, date: unknown, schedule: object = {}, more: object[] = []) =>
    send('schedule/create', {
      schedule: { name, ...schedule },
      conditions: [
        { field: 'date', op: 'isapprox', value: date },
        { field: 'amount', op: 'isapprox', value: -1000 },
        ...more,
      ],
    });

  beforeAll(async () => {
    await initTestEngine();
    for (const register of [registerSaveSchedule, registerUpdateRule, registerDeleteRule]) {
      register({
        tool: (name: string, _d: string, _s: unknown, _a: unknown, handler: never) => {
          handlers[name] = handler;
        },
      } as never);
    }
  });

  beforeEach(async () => {
    await createFreshBudget(async () => {
      checking = await api.createAccount({ name: 'Checking' } as never, 0);
      savings = await api.createAccount({ name: 'Savings' } as never, 0);
      landlord = await api.createPayee({ name: 'Landlord' } as never);
      const group = await api.createCategoryGroup({ name: 'Home' } as never);
      food = await api.createCategory({ name: 'Food', group_id: group } as never);
    });
  });

  afterAll(async () => {
    vi.useRealTimers();
    await shutdownTestEngine();
  });

  const transferTo = async (account: string) =>
    (await api.getPayees()).find((p) => p.transfer_acct === account)!.id;

  describe('creating', () => {
    it('shows it first, starting with NEW, and saves nothing', async () => {
      const text = await preview({
        name: 'Rent',
        amount: -500,
        date: `${YEAR}-03-05`,
        frequency: 'monthly',
        account: 'checking',
        payee: 'landlord',
      });
      expect(text).toMatch(/^NEW schedule "Rent"\. Nothing was saved yet:/);
      expect(text).toContain('Amount: about -500.00, money out');
      expect(text).toContain(`Date: every month, from ${YEAR}-03-05`);
      expect(text).toContain(`Next dates: ${YEAR}-03-05, ${YEAR}-04-05, ${YEAR}-05-05`);
      expect(text).toContain('Account: Checking');
      expect(text).toContain('Payee: Landlord');
      expect(text).toContain('Posts by itself: no');
      expect(text).toMatch(/confirm: true\.$/);
    });

    it('saves what the preview showed, with the switch to post by itself off', async () => {
      const text = await rent();
      const saved = await get('Rent');
      expect(text).toContain('New schedule created:');
      expect(text).toContain(saved.id);
      expect(text).toContain(`Next dates: ${YEAR}-03-05, ${YEAR}-04-05, ${YEAR}-05-05`);
      expect(saved).toMatchObject({
        amount: -50000,
        amountOp: 'isapprox',
        next_date: `${YEAR}-03-05`,
        account: checking,
        payee: landlord,
        posts_transaction: false,
        completed: false,
      });
    });

    it('links the payment when it comes, and leaves others alone', async () => {
      await rent();
      const { id } = await get('Rent');
      const add = async (row: object) => {
        await api.addTransactions(checking, [{ payee: landlord, ...row }] as never);
      };
      await add({ date: `${YEAR}-03-06`, amount: -50000, notes: 'paid' });
      await add({ date: `${YEAR}-03-05`, amount: -70000, notes: 'other' });
      const rows = await api.getTransactions(checking, `${YEAR}-03-01`, `${YEAR}-03-31`);
      expect(
        rows.map((r) => [r.notes, (r as { schedule?: string }).schedule ?? null]).sort(),
      ).toEqual([
        ['other', null],
        ['paid', id],
      ]);
    });

    it('never writes "undefined" or "null" for what was left out', async () => {
      const text = await save({ name: 'Loose', amount: -5, date: day(3) });
      expect(text).toContain(`Date: once, on ${day(3)}`);
      expect(text).toContain('It has no payee, so Actual links to it any transaction with');
      const rule = await ruleOf('Loose');
      expect(rule.conditions.map((c) => c.field).sort()).toEqual(['amount', 'date']);

      await save({ schedule: 'Loose', amount: -6 });
      await save({ schedule: 'Loose', name: 'Looser', payee: 'Landlord' });
      const after = await ruleOf('Looser');
      expect(after.conditions.map((c) => c.field).sort()).toEqual(['amount', 'date', 'payee']);
      expect(JSON.stringify([rule, after])).not.toMatch(/"(undefined|null)"/);

      const some = await preview({ name: 'x', amount: -5, date: day(3), account: 'Checking' });
      expect(some).toContain('any transaction of that account with');
    });

    it('creates a payee only when it is confirmed, and says so before', async () => {
      const args = { name: 'Gym', amount: -20, date: 'today', payee: ' New Gym ' };
      expect(await preview(args)).toContain('Payee: New Gym (new, created with this)');
      await save(args);
      const made = (await api.getPayees()).filter((p) => p.name === 'New Gym');
      expect(made).toHaveLength(1);
      expect((await get('Gym')).payee).toBe(made[0].id);
      expect((await get('Gym')).next_date).toBe(day(0));
    });

    it('says that the payee was created when the schedule could not be', async () => {
      const engine = testInternal();
      const real = engine.send.bind(engine) as (...args: unknown[]) => Promise<unknown>;
      const spy = vi.spyOn(engine, 'send').mockImplementation(((order: string, args: unknown) =>
        order === 'schedule/create' ? Promise.reject(new Error('disk full')) : real(order, args)) as never);
      try {
        const args = { name: 'Gym', amount: -20, date: day(1), confirm: true };
        const reply = await call('save_schedule', { ...args, payee: 'New Gym' });
        expect(reply.isError).toBe(true);
        expect(reply.text).toMatch(/disk full.*not saved, but the payee "New Gym" was created/);
        // With a payee that was there, there is nothing else to say.
        const plain = await call('save_schedule', { ...args, payee: 'Landlord' });
        expect(plain.text).toBe('Error: disk full');
      } finally {
        spy.mockRestore();
      }
      expect((await api.getPayees()).filter((p) => p.name === 'New Gym')).toHaveLength(1);
      expect(await all()).toEqual([]);
    });

    it('names the active one with the same payee and account, and still creates', async () => {
      await rent();
      const { id } = await get('Rent');
      const twin = { name: 'Rent 2', amount: -9, date: day(9), account: 'Checking', payee: landlord };
      const text = await preview(twin);
      expect(text).toContain(`"Rent", about -500.00, next ${YEAR}-03-05`);
      expect(text).toContain(`pass schedule: "${id}"`);
      expect(await preview({ ...twin, account: 'Savings' })).not.toContain('already an active');
      expect(await preview({ ...twin, payee: 'Someone new' })).not.toContain('already an active');
      await api.createPayee({ name: 'Bakery' } as never);
      expect(await preview({ ...twin, payee: 'Bakery' })).not.toContain('already an active');
      const account = { field: 'account', op: 'is', value: checking };
      await raw('Anyone', day(9), { completed: false }, [account]);
      expect(await preview({ ...twin, payee: 'Someone new' })).not.toContain('already an active');
      await send('schedule/delete', { id: (await get('Anyone')).id });

      await save({ schedule: 'Rent', finished: true });
      expect(await preview(twin)).not.toContain('already an active');
      await save(twin);
      expect(await all()).toHaveLength(2);
    });

    it('refuses a name that is taken, whatever its case, finished or not', async () => {
      await rent();
      const args = { name: ' RENT', amount: -1, date: day(1) };
      await refused(args, /already a schedule "Rent"\. To change it, pass schedule: "/);
      await save({ schedule: 'Rent', finished: true });
      await refused(args, /"Rent", which is finished/);
    });

    it('refuses what is missing, blank or does not add up', async () => {
      const ok = { name: 'A', amount: -1, date: day(1) };
      await refused({ amount: -1 }, /needs name and date\. To change one that exists, pass schedule/);
      await refused({ ...ok, finished: true }, /finished needs schedule/);
      await refused({ ...ok, finished: false }, /finished needs schedule/);
      for (const field of ['schedule', 'name', 'account', 'payee', 'date']) {
        await refused({ ...ok, [field]: ' ' }, new RegExp(`${field} cannot be blank`));
      }
      await refused({ ...ok, amount_max: -5, exact_amount: true }, /does not go with exact_amount/);
      await refused({ ...ok, amount_max: 5 }, /same sign/);
      await refused({ ...ok, interval: 2 }, /only go with a schedule that repeats/);
      await refused({ ...ok, end_date: day(9) }, /only go with a schedule that repeats/);
      await refused({ ...ok, weekend: 'after' }, /only go with a schedule that repeats/);
      await refused({ ...ok, frequency: 'daily', interval: 0 }, /whole number/);
      await refused({ ...ok, frequency: 'daily', interval: 1.5 }, /whole number/);
      await refused({ ...ok, date: day(-1) }, /has already passed/);
      await refused({ ...ok, date: `${YEAR}-02-30` }, /not a day that exists/);
      await refused({ ...ok, frequency: 'daily', end_date: `${YEAR}-02-30` }, /not a day that exists/);
      await refused({ ...ok, frequency: 'daily', date: day(-9), end_date: day(-1) }, /No date is left/);
    });
  });

  describe('dates', () => {
    const shown = async (args: object) =>
      await preview({ name: 'D', amount: -1, frequency: 'monthly', ...args });

    it('keeps a monthly on the 31st at the end of every month', async () => {
      const text = await shown({ date: `${YEAR}-01-31` });
      expect(text).toMatch(new RegExp(`Next dates: ${YEAR}-01-31, ${YEAR}-02-2[89], ${YEAR}-03-31`));
      expect(text).toContain('set for the last day of the month');
    });

    it('warns of the days that some months or years do not have', async () => {
      expect(await shown({ date: `${YEAR}-01-30` })).toMatch(
        new RegExp(`Next dates: ${YEAR}-01-30, ${YEAR}-02-2[89], ${YEAR}-03-30[^]*no day 30 it falls on the last day`),
      );
      expect(await shown({ date: `${YEAR}-01-28` })).not.toMatch(/last day|older than/);
      const leap = YEAR + ((4 - (YEAR % 4)) % 4);
      expect(await shown({ date: `${leap}-02-29`, frequency: 'yearly' })).toMatch(
        new RegExp(`${leap}-02-29, ${leap + 1}-02-28[^]*not leap years it falls on 28 February`),
      );
      const on = (value: number, type = 'day', more: Array<{ type: string; value: number }> = []) =>
        dayNotes({ start: '2027-01-15', frequency: 'monthly', patterns: [{ type, value }, ...more] });
      expect(on(30)[0]).toContain('no day 30');
      expect(on(29)[0]).toContain('no day 29');
      // With several days, one sentence about the first would be half of it.
      expect(on(30, 'day', [{ type: 'day', value: 5 }])).toEqual([]);
      expect([...on(-1), ...on(5), ...on(30, 'FR')]).toEqual([]);
    });

    it('keeps its day when it is waiting on the last one of a short month', async () => {
      // Actual 27.1 moves these to the end of February, and changing only the
      // interval starts from the day it is waiting on.
      const change = (start: string, next: string, frequency = 'monthly', input: object = {}) =>
        buildWhen({ start, frequency, patterns: [] }, next, { interval: 2, ...input }, '2027-02-01');
      const every2 = await change('2027-01-30', '2027-02-28');
      expect(await upcoming(every2, '2027-02-01', 3)).toEqual(['2027-02-28', '2027-04-30', '2027-06-30']);
      expect(await change('2027-01-29', '2027-02-28')).toMatchObject({ patterns: [{ type: 'day', value: 29 }] });
      expect(await change('2027-01-31', '2027-02-28')).toMatchObject({ patterns: [{ type: 'day', value: -1 }] });
      expect(await change('2027-01-28', '2027-02-28')).toMatchObject({ patterns: [] });

      await expect(change('2024-02-29', '2027-02-28', 'yearly')).rejects.toThrow(/29 February.*Pass date/);
      // A date, or another frequency in either direction, leaves nothing to ask.
      expect(await change('2024-02-29', '2027-02-28', 'yearly', { date: '2027-03-01' })).toMatchObject({ start: '2027-03-01' });
      expect(await change('2024-02-29', '2027-02-28', 'yearly', { frequency: 'weekly' })).toMatchObject({ start: '2027-02-28' });
      expect(await change('2024-02-29', '2027-03-29', 'monthly', { frequency: 'yearly' })).toMatchObject({ start: '2027-03-29' });
      // Days that were already written down stay as they are.
      const written = { start: '2027-01-31', frequency: 'monthly', patterns: [{ type: 'day', value: 15 }] };
      expect(await buildWhen(written, '2027-02-15', { interval: 2 }, '2027-02-01')).toMatchObject({ patterns: written.patterns });
      expect(await change('2024-02-29', '2028-02-29', 'yearly')).toMatchObject({ start: '2028-02-29' });
      expect(await change('2024-02-28', '2027-02-28', 'yearly')).toMatchObject({ start: '2027-02-28' });
    });

    it('repeats, ends and moves off weekends as asked', async () => {
      const args = { date: `${YEAR}-03-01`, frequency: 'daily', interval: 2, end_date: `${YEAR}-03-03` };
      const text = await shown(args);
      expect(text).toContain(`every 2 days, from ${YEAR}-03-01, until ${YEAR}-03-03`);
      expect(text).toContain(`Next dates: ${YEAR}-03-01, ${YEAR}-03-03\n`);

      const first = new Date(YEAR, 2, 1);
      const saturday = 1 + ((6 - first.getDay() + 7) % 7);
      const on = (d: number) => formatDate(new Date(YEAR, 2, d));
      for (const [weekend, moved] of [
        ['keep', on(saturday)],
        ['before', on(saturday - 1)],
        ['after', on(saturday + 2)],
      ] as const) {
        const name = `W ${weekend}`;
        const said = await save({ name, amount: -1, date: on(saturday), frequency: 'yearly', weekend });
        expect(said).toContain(`Next dates: ${moved}`);
        expect((await get(name)).next_date).toBe(moved);
      }
    });

    it('starts from today when the first date is past', async () => {
      await save({ name: 'Old', amount: -1, date: day(-10), frequency: 'weekly' });
      expect((await get('Old')).next_date).toBe(day(4));
    });
  });

  describe('changing', () => {
    it('says it is a change, shows only what changes, and keeps the rest', async () => {
      await rent();
      const before = await get('Rent');
      const { conditions } = await ruleOf('Rent');
      const text = await preview({ schedule: 'rent', amount: -550 });
      expect(text).toMatch(/^Change to the existing schedule "Rent"\. Nothing was saved yet:/);
      expect(text).toContain('Amount: about -500.00, money out → about -550.00, money out');
      expect(text).not.toMatch(/ {2}(Payee|Account|Date|Name):/);
      expect(text).toContain('Posts by itself: no');

      expect(await save({ schedule: 'rent', amount: -550 })).toContain('Schedule updated:');
      expect(await get('Rent')).toEqual({ ...before, amount: -55000 });
      const after = (await ruleOf('Rent')).conditions;
      expect(after.filter((c) => c.field !== 'amount')).toEqual(
        conditions.filter((c) => c.field !== 'amount'),
      );
    });

    it('refuses a schedule that is not there, and never creates one', async () => {
      await rent();
      const full = { name: 'New', amount: -1, date: day(1) };
      await refused({ schedule: 'Rental', ...full }, /no schedule "Rental"\. There are: "Rent"/);
      await refused({ schedule: '3f0f4c1e-0000-4000-8000-000000000000', ...full }, /no schedule/);
      await refused({ schedule: 'Rent' }, /No changes given/);

      const spy = vi.spyOn(await import('@actual-app/api'), 'getSchedules').mockResolvedValue([
        { id: 'one', name: 'Rent' },
        { id: 'two', name: 'rent' },
      ] as never);
      try {
        await refused({ schedule: 'Rent', amount: -1 }, /one.*two/);
      } finally {
        spy.mockRestore();
      }
    });

    it('changes one by its id: with no name, or as a reply said', async () => {
      const id = (await raw('', day(5))) as string;
      const byId = async (wanted: string) => (await all()).find((s) => s.id === wanted)!;
      expect((await byId(id)).name).toBeNull();
      expect(await preview({ schedule: id, amount: -20 })).toContain(`(unnamed, ${id})`);
      await save({ schedule: id, amount: -20 });
      expect(await byId(id)).toMatchObject({ amount: -2000, name: null });

      await rent();
      const taken = await call('save_schedule', { name: 'rent', amount: -1, date: day(1) });
      const said = /pass schedule: "([^"]+)"/.exec(taken.text)![1];
      await save({ schedule: said, amount: -30 });
      expect((await get('Rent')).amount).toBe(-3000);
      expect(await all()).toHaveLength(2);
    });

    it('changes the amount between about, exact and a range', async () => {
      await rent({ exact_amount: true });
      const amount = async () => {
        const row = await get('Rent');
        return [row.amountOp, row.amount];
      };
      expect(await amount()).toEqual(['is', -50000]);
      await save({ schedule: 'Rent', amount: -510 });
      expect(await amount()).toEqual(['is', -51000]);
      await save({ schedule: 'Rent', exact_amount: false });
      expect(await amount()).toEqual(['isapprox', -51000]);
      const range = await save({ schedule: 'Rent', amount: -400, amount_max: -600 });
      expect(range).toContain('Amount: -600.00 to -400.00, money out');
      expect(await amount()).toEqual(['isbetween', { num1: -60000, num2: -40000 }]);
      await refused({ schedule: 'Rent', exact_amount: true }, /needs amount/);
      await refused({ schedule: 'Rent', amount_max: -5 }, /needs amount/);
      await save({ schedule: 'Rent', amount: -500 });
      expect(await amount()).toEqual(['isapprox', -50000]);
    });

    it('answers that nothing changes when it is like that already', async () => {
      await rent();
      const before = await everything();
      const same = {
        schedule: 'Rent', name: 'Rent', amount: -500, date: `${YEAR}-03-05`, account: 'Checking',
        payee: 'Landlord', frequency: 'monthly', interval: 1, weekend: 'keep', end_date: 'never',
        finished: false, confirm: true,
      };
      const reply = await call('save_schedule', same);
      expect(reply.text).toContain('already is like this. Nothing was saved.');
      expect(await everything()).toEqual(before);
    });

    it('moves the whole recurrence to a new date', async () => {
      await rent();
      const text = await preview({ schedule: 'Rent', date: `${YEAR}-04-10` });
      expect(text).toContain(`Next dates: ${YEAR}-03-05, ${YEAR}-04-05, ${YEAR}-05-05 → ${YEAR}-04-10`);
      await save({ schedule: 'Rent', date: `${YEAR}-04-10` });
      expect((await get('Rent')).next_date).toBe(`${YEAR}-04-10`);
      await save({ schedule: 'Rent', frequency: 'weekly', interval: 2 });
      expect((await get('Rent')).date).toMatchObject({
        start: `${YEAR}-04-10`, frequency: 'weekly', interval: 2,
      });
      await save({ schedule: 'Rent', frequency: 'once' });
      expect((await get('Rent')).date).toBe(`${YEAR}-04-10`);
      await save({ schedule: 'Rent', frequency: 'yearly' });
      expect((await get('Rent')).date).toMatchObject({ start: `${YEAR}-04-10`, frequency: 'yearly' });
    });

    it('starts from the real day when a weekend had moved the next one', async () => {
      const first = new Date(YEAR, 2, 1).getDay();
      const sunday = formatDate(new Date(YEAR, 2, 1 + ((7 - first) % 7)));
      for (const weekend of ['before', 'after']) {
        const name = `S ${weekend}`;
        await save({ name, amount: -1, date: sunday, frequency: 'monthly', weekend });
        expect((await get(name)).next_date).not.toBe(sunday);
        await save({ schedule: name, interval: 2 });
        expect((await get(name)).date).toMatchObject({ start: sunday, interval: 2 });
      }
    });

    it('starts from its own next day when weekends stay', async () => {
      const first = new Date(YEAR, 2, 1).getDay();
      const monday = formatDate(new Date(YEAR, 2, 1 + ((8 - first) % 7)));
      const saturday = formatDate(new Date(YEAR, 2, Number(monday.slice(8)) - 2));
      await save({ name: 'M', amount: -1, date: saturday, frequency: 'daily' });
      const { id } = await get('M');
      while ((await get('M')).next_date !== monday) await send('schedule/skip-next-date', { id });
      await save({ schedule: 'M', interval: 3 });
      expect((await get('M')).date).toMatchObject({ start: monday });
    });

    it('keeps the end and the weekends when the day changes', async () => {
      await rent({ end_date: `${YEAR}-12-31`, weekend: 'before' });
      await save({ schedule: 'Rent', date: `${YEAR}-04-10` });
      expect((await get('Rent')).date).toMatchObject({
        endMode: 'on_date', endDate: `${YEAR}-12-31`, skipWeekend: true, weekendSolveMode: 'before',
      });
    });

    it('does not take what the app leaves beside a date for a change', async () => {
      const start = `${YEAR}-03-05`;
      await raw('App', { start, frequency: 'weekly', patterns: [{ type: 'day', value: 12 }] });
      const reply = await call('save_schedule', { schedule: 'App', date: start, confirm: true });
      expect(reply.text).toContain('already is like this');
    });

    it('keeps days it cannot write, and replaces them only when asked in full', async () => {
      const patterns = [{ type: 'FR', value: -1 }];
      await raw('Friday', { start: `${YEAR}-01-01`, frequency: 'monthly', patterns });
      await save({ schedule: 'Friday', end_date: `${YEAR}-12-31`, weekend: 'before' });
      expect((await get('Friday')).date).toMatchObject({
        patterns, endMode: 'on_date', endDate: `${YEAR}-12-31`, skipWeekend: true,
      });
      await refused({ schedule: 'Friday', date: `${YEAR}-02-03` }, /pass both date and frequency/);
      await refused({ schedule: 'Friday', interval: 2 }, /pass both date and frequency/);
      await save({ schedule: 'Friday', date: `${YEAR}-02-03`, frequency: 'monthly' });
      expect((await get('Friday')).date).toMatchObject({ start: `${YEAR}-02-03`, patterns: [] });
    });

    it('keeps the last day of the month when only the interval changes', async () => {
      await save({ name: 'End', amount: -1, date: `${YEAR}-01-31`, frequency: 'monthly' });
      await save({ schedule: 'End', interval: 3 });
      expect((await get('End')).date).toMatchObject({ patterns: [{ type: 'day', value: -1 }] });
      await save({ schedule: 'End', date: `${YEAR}-02-15` });
      expect((await get('End')).date).toMatchObject({ patterns: [], interval: 3 });
      expect((await get('End')).next_date).toBe(`${YEAR}-02-15`);
    });

    it('does not start a count again without asking', async () => {
      const date = { start: `${YEAR}-01-01`, frequency: 'monthly', endMode: 'after_n_occurrences', endOccurrences: 6 };
      await raw('Loan', date);
      await refused({ schedule: 'Loan', interval: 2 }, /ends after 6 times.*end_date/);
      await save({ schedule: 'Loan', weekend: 'after' });
      expect((await get('Loan')).date).toMatchObject({ endOccurrences: 6, endMode: 'after_n_occurrences' });
      await save({ schedule: 'Loan', interval: 2, end_date: 'never' });
      expect((await get('Loan')).date).toMatchObject({ endMode: 'never', interval: 2 });
    });

    it('keeps an exact date exact', async () => {
      await rent();
      const { id } = await get('Rent');
      const { conditions } = await ruleOf('Rent');
      const date = conditions.find((c) => c.field === 'date')!;
      await send('schedule/update', { schedule: { id }, conditions: [{ ...date, op: 'is' }] });
      await save({ schedule: 'Rent', date: `${YEAR}-03-09` });
      expect((await ruleOf('Rent')).conditions.find((c) => c.field === 'date')!.op).toBe('is');
    });

    it('shows how the next date moves when the account changes', async () => {
      await rent();
      await send('schedule/skip-next-date', { id: (await get('Rent')).id });
      expect((await get('Rent')).next_date).toBe(`${YEAR}-04-05`);
      const args = { schedule: 'Rent', account: 'Savings' };
      expect(await preview(args)).toContain(
        `Next dates: ${YEAR}-04-05, ${YEAR}-05-05 → ${YEAR}-03-05`,
      );
      await save(args);
      expect(await get('Rent')).toMatchObject({ next_date: `${YEAR}-03-05`, account: savings });
    });

    it('renames, and says which budget templates stop working', async () => {
      await rent();
      await send('notes-save', { id: food, note: 'x\n#template-2 schedule full Rent [increase 5%]' });
      await refused({ schedule: 'Rent', name: ' ' }, /blank/);
      const text = await preview({ schedule: 'Rent', name: 'House' });
      expect(text).toContain('Name: Rent → House');
      expect(text).toContain('The budget template of Food uses the name "Rent"');
      expect(await preview({ schedule: 'Rent', amount: -1 })).not.toContain('template');
      await save({ schedule: 'Rent', name: 'House' });
      expect(await preview({ schedule: 'House', name: 'Rent' })).not.toContain('template');
      await save({ name: 'Other', amount: -1, date: day(1) });
      await refused({ schedule: 'Other', name: 'house' }, /already a schedule "House"/);
      // Its own name in another case is not taken.
      await save({ schedule: 'House', name: 'HOUSE' });
    });

    it('knows when a template goes by the id, which a rename does not break', async () => {
      await rent();
      const { id } = await get('Rent');
      const template = { type: 'schedule', directive: 'template', priority: 0, name: 'Rent' };
      const uses = async (templates: object[], source: string) => {
        await send('budget/set-category-automations', {
          categoriesWithTemplates: [{ id: food, templates }],
          settings: { source },
        });
        return (await preview({ schedule: 'Rent', name: 'House' })).includes('template of Food');
      };
      expect(await uses([template], 'ui')).toBe(true);
      expect(await uses([{ ...template, scheduleId: id }], 'ui')).toBe(false);
      // The notes of a category that uses automations are ignored by Actual.
      await send('notes-save', { id: food, note: '#template schedule Rent' });
      expect(await uses([{ ...template, scheduleId: id }], 'ui')).toBe(false);
      expect(await uses([], 'notes')).toBe(true);
    });

    it('leaves alone what somebody added to the rule', async () => {
      await rent();
      const rule = await ruleOf('Rent');
      await api.updateRule({
        ...rule,
        actions: [...rule.actions, { op: 'set', field: 'category', value: food }],
      } as never);
      await save({ schedule: 'Rent', amount: -7, date: `${YEAR}-06-01` });
      const after = await ruleOf('Rent');
      expect(after.id).toBe(rule.id);
      expect(after.actions).toHaveLength(2);
      const text = await preview({ schedule: 'Rent', finished: true });
      expect(text).toMatch(/Its rule stops doing this too: .*category = Food/);
    });
  });

  describe('accounts and payees', () => {
    const base = { name: 'T', amount: -5, date: day(2) };

    it('makes a transfer with the id of the payee of an account', async () => {
      const payee = await transferTo(savings);
      const text = await save({ ...base, account: 'Checking', payee });
      expect(text).toContain('Payee: transfer: Savings');
      await refused({ schedule: 'T', account: 'Savings' }, /cannot go to the account it comes from/);
      await refused({ ...base, name: 'U', account: 'Savings', payee }, /cannot go to the account/);
      await refused({ ...base, name: 'U', payee: 'Savings' }, new RegExp(`one of your accounts.*${payee}`));
    });

    it('says when an ordinary payee shares the name of an account', async () => {
      const own = await api.createPayee({ name: 'Savings' } as never);
      const text = await preview({ ...base, account: 'Checking', payee: 'savings' });
      expect(text).toContain('both an ordinary payee and one of your accounts');
      expect(text).toContain(await transferTo(savings));
      expect(await preview({ ...base, account: 'Checking', payee: own })).not.toContain('both an');
    });

    it('refuses an account or a payee that is unknown, ambiguous or closed', async () => {
      const closing = await transferTo(savings);
      await api.createPayee({ name: 'Twin' } as never);
      await api.createPayee({ name: 'twin' } as never);
      await refused({ ...base, payee: 'Twin' }, /Ambiguous payee/);
      await refused({ ...base, payee: '3f0f4c1e-0000-4000-8000-000000000000' }, /No payee has the id/);
      for (const account of ['Check', '3f0f4c1e-0000-4000-8000-000000000000']) {
        await refused({ ...base, account }, /No account/);
      }
      await api.addTransactions(savings, [{ date: day(0), amount: 100 }] as never);
      await api.closeAccount(savings, checking);
      for (const args of [{ account: savings }, { account: 'Savings' }, { payee: closing }]) {
        await refused({ ...base, ...args }, /closed|No account|No payee/);
      }
      expect(await all()).toEqual([]);
    });
  });

  describe('finishing and restarting', () => {
    it('finishes on its own, and starts again from today', async () => {
      await rent();
      await refused({ schedule: 'Rent', finished: true, amount: -1 }, /goes on its own, without amount/);
      const text = await preview({ schedule: 'Rent', finished: true });
      expect(text).toContain('→ none, it is finished');
      expect(text).toContain('already linked to it stay linked');
      expect(text).not.toContain('Its rule stops');
      await save({ schedule: 'Rent', finished: true });
      expect((await get('Rent')).completed).toBe(true);
      const again = await call('save_schedule', { schedule: 'Rent', finished: true, confirm: true });
      expect(again.text).toContain('already is like this');

      const edited = await save({ schedule: 'Rent', amount: -5 });
      expect(edited).toContain('stays finished');
      expect((await get('Rent')).completed).toBe(true);

      await send('schedule/skip-next-date', { id: (await get('Rent')).id });
      expect(await preview({ schedule: 'Rent', finished: false })).toContain(
        `Next dates: none, it is finished → ${YEAR}-03-05`,
      );
      await save({ schedule: 'Rent', finished: false });
      expect(await get('Rent')).toMatchObject({ completed: false, next_date: `${YEAR}-03-05` });
    });

    it('asks for a date when none is left', async () => {
      await raw('Once', day(-3), { completed: true });
      await refused({ schedule: 'Once', finished: false }, /No date is left.*Pass a later date,/);
      await save({ schedule: 'Once', finished: false, date: day(3) });
      expect(await get('Once')).toMatchObject({ completed: false, next_date: day(3) });

      // Any other field of a past one can still change.
      await raw('Past', day(-3));
      await save({ schedule: 'Past', amount: -8, frequency: 'once' });
      expect(await get('Past')).toMatchObject({ next_date: day(-3), amount: -800 });

      await raw('Ended', { start: day(-30), frequency: 'daily', endMode: 'on_date', endDate: day(-9) }, { completed: true });
      await refused({ schedule: 'Ended', finished: false }, /date or end_date/);
      await save({ schedule: 'Ended', finished: false, end_date: day(9) });
      expect((await get('Ended')).next_date).toBe(day(0));
    });
  });

  describe('one that posts by itself', () => {
    const own = () => [
      { field: 'account', op: 'is', value: checking },
      { field: 'payee', op: 'is', value: landlord },
    ];
    const count = async () =>
      (await api.getTransactions(checking, day(-60), day(60))).map((r) => [r.date, r.amount]);

    it('keeps the switch, and says what will be created when it is due', async () => {
      await raw('Auto', { start: `${YEAR}-01-01`, frequency: 'monthly' }, { posts_transaction: true }, own());
      const later = await preview({ schedule: 'Auto', amount: -12 });
      expect(later).toContain('Posts by itself: yes');
      expect(later).not.toContain('Actual creates');

      const args = { schedule: 'Auto', amount: -12, date: 'today' };
      const said = `Actual creates a transaction of -12.00 in Checking, dated ${day(0)}.`;
      expect(await preview(args)).toContain(said);
      expect(await save(args)).toContain(said);
      expect((await get('Auto')).posts_transaction).toBe(true);

      expect(await count()).toEqual([]);
      await send('schedule/force-run-service');
      expect(await count()).toEqual([[day(0), -1200]]);
      // Paid already, so nothing else is announced, and nothing comes.
      expect(await preview({ schedule: 'Auto', name: 'Auto 2' })).not.toContain('Actual creates');
      await send('schedule/force-run-service');
      expect(await count()).toHaveLength(1);
    });

    it('says it for one that is restarted, and for a range, at its middle', async () => {
      await raw('Auto', { start: day(0), frequency: 'weekly' }, { posts_transaction: true, completed: true }, own());
      const range = { schedule: 'Auto', amount: -10, amount_max: -20 };
      expect(await preview(range)).not.toContain('Actual creates');
      expect(await preview({ ...range, finished: false })).toContain('a transaction of -15.00 in Checking');
      await save({ ...range, finished: false });
      await send('schedule/force-run-service');
      expect(await count()).toEqual([[day(0), -1500]]);
    });

    it('says nothing when the switch is off', async () => {
      await raw('Hand', day(0), {}, own());
      expect(await preview({ schedule: 'Hand', amount: -3 })).not.toContain('Actual creates');
      await send('schedule/force-run-service');
      expect(await count()).toEqual([]);
    });

    it('says nothing without an account, which is when Actual creates nothing', async () => {
      await raw('Auto', day(0), { posts_transaction: true });
      expect(await preview({ schedule: 'Auto', amount: -3 })).not.toContain('Actual creates');
      await send('schedule/force-run-service');
      expect(await count()).toEqual([]);
    });
  });

  it('is where the rule tools send whoever wants to change its rule', async () => {
    await rent();
    const { id } = await ruleOf('Rent');
    const change = await call('update_rule', { rule_id: id, stage: 'pre' });
    expect(change.text).toContain('save_schedule');
    const gone = await call('delete_rule', { rule_id: id, confirm: true });
    expect(gone.isError).toBe(true);
    expect(gone.text).toContain('save_schedule');
    expect(await ruleOf('Rent')).toBeDefined();
  });

  it('creates one of two sent together with the same name', async () => {
    const args = { name: 'Same', amount: -1, date: day(1), confirm: true };
    const replies = await Promise.all([call('save_schedule', args), call('save_schedule', args)]);
    expect(replies.map((r) => r.isError)).toEqual([false, true]);
    expect(replies[1].text).toMatch(/already a schedule "Same"/);
    expect(await all()).toHaveLength(1);
  });

  // The last two move the clock, which the engine does not let go back.
  it('counts every payment an overdue one that posts by itself will make', async () => {
    const start = new Date();
    const at = (days: number) =>
      new Date(start.getFullYear(), start.getMonth(), start.getDate() + days, 12);
    await raw('Auto', { start: day(0), frequency: 'weekly' }, { posts_transaction: true }, [
      { field: 'account', op: 'is', value: checking },
    ]);
    const due = [day(0), day(7)];
    vi.useFakeTimers({ toFake: ['Date'], now: at(8) });
    const text = await preview({ schedule: 'Auto', name: 'Weekly' });
    expect(text).toContain(`2 transactions of -10.00 in Checking, dated ${due.join(', ')}.`);
    await send('schedule/force-run-service');
    const rows = await api.getTransactions(checking, due[0], due[1]);
    expect(rows.map((r) => r.date).sort()).toEqual(due);
    vi.useRealTimers();
  });

  it('knows the date Actual saves on a Saturday that moves to the Friday before', async () => {
    const start = new Date();
    const saturday = new Date(
      start.getFullYear(), start.getMonth(), start.getDate() + 9 + ((6 - start.getDay() + 5) % 7), 12,
    );
    vi.useFakeTimers({ toFake: ['Date'], now: saturday });
    expect(new Date().getDay()).toBe(6);
    const args = { name: 'Sat', amount: -1, date: day(0), frequency: 'monthly', weekend: 'before' };
    expect(await preview(args)).toContain(`Next dates: ${day(-1)}, `);
    await save(args);
    expect((await get('Sat')).next_date).toBe(day(-1));
    vi.useRealTimers();
  });
});
