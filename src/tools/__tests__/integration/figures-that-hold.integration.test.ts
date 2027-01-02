import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

vi.mock('../../../connection.js', async () => {
  const real = await vi.importActual<typeof import('@actual-app/api')>('@actual-app/api');
  return {
    ensureConnection: vi.fn().mockResolvedValue(undefined),
    getInternal: () => (real as unknown as { internal: unknown }).internal,
  };
});

import { initTestEngine, shutdownTestEngine, createFreshBudget, api } from './actual-engine.js';
import { registerSpendingProjection } from '../../analysis/spending-projection.js';
import { registerSpendingByCategory } from '../../analysis/spending-by-category.js';
import { registerCategoryTrends } from '../../analysis/category-trends.js';
import { registerMonthlySummary } from '../../analysis/monthly-summary.js';
import { registerBudgetVsActual } from '../../analysis/budget-vs-actual.js';
import { registerGetBudgetMonth } from '../../read/get-budget-month.js';
import { registerGetBudgetSummary } from '../../read/get-budget-summary.js';
import { registerGetCategoryBalance } from '../../read/get-category-balance.js';
import { registerGetTransactions } from '../../read/get-transactions.js';
import { registerBalanceHistory } from '../../read/balance-history.js';
import { formatDate, getMonthRange, resolveMonth } from '../../../utils/dates.js';

type Reply = { content: Array<{ text: string }>; isError?: boolean };
async function ask(
  register: (server: never) => void,
  args: Record<string, unknown> = {},
): Promise<Reply & { text: string }> {
  let handler: ((args: Record<string, unknown>) => Promise<Reply>) | undefined;
  register({ tool: (...a: unknown[]) => (handler = a.at(-1) as typeof handler) } as never);
  const reply = await handler!(args);
  return { ...reply, text: reply.content[0].text };
}

/** This month and the ones before it, newest first. */
const MONTHS = getMonthRange(resolveMonth(), 5);
const [NOW, LAST, BEFORE, THIRD] = MONTHS;
const inDays = (days: number) => {
  const d = new Date();
  return formatDate(new Date(d.getFullYear(), d.getMonth(), d.getDate() + days));
};

describe.skipIf(process.env.SKIP_ACTUAL_INTEGRATION === '1')('figures that hold', () => {
  let account = '';
  let living = '';
  const ids: Record<string, string> = {};

  const fresh = (name: string, categories: string[]) =>
    createFreshBudget(async () => {
      account = await api.createAccount({ name: 'Checking', type: 'checking' } as never, 0);
      living = await api.createCategoryGroup({ name: 'Living' } as never);
      for (const c of categories) {
        ids[c] = await api.createCategory({ name: c, group_id: living } as never);
      }
    }, name);
  const add = (rows: Array<[date: string, amount: number, category?: string]>) =>
    api.addTransactions(
      account,
      rows.map(([date, amount, c]) => ({ date, amount, category: c && ids[c] })) as never,
    );

  beforeAll(initTestEngine, 60_000);
  afterAll(shutdownTestEngine);

  it('spending_projection calls an overspent category over, and only an exact one paid', async () => {
    await fresh('projection', ['Groceries', 'Rent']);
    await add([
      [`${NOW}-01`, -50000, 'Groceries'],
      [`${NOW}-01`, -80000, 'Rent'],
    ]);
    await api.setBudgetAmount(NOW, ids.Groceries, 10000);
    await api.setBudgetAmount(NOW, ids.Rent, 80000);
    const { text } = await ask(registerSpendingProjection, { month: NOW });
    expect(text).toMatch(/Groceries .* OVER/);
    expect(text).toMatch(/Rent .* Paid/);
    expect(text).toMatch(/over budget: 1 \(1 already over\)/);
    expect(text).toContain('Projected overspend: -400.00');
  });

  describe('spending_by_category', () => {
    it('adds up every category, not only the ones shown', async () => {
      await fresh('limit', ['A', 'B', 'C', 'D']);
      await add([
        [`${LAST}-02`, -6000, 'A'],
        [`${LAST}-02`, -3000, 'B'],
        [`${LAST}-02`, -1000, 'C'],
        [`${LAST}-02`, 500, 'D'],
      ]);
      const range = { start_date: `${LAST}-01`, end_date: `${LAST}-28` };
      const { text } = await ask(registerSpendingByCategory, { ...range, limit: 2 });
      expect(text).toMatch(/A +Living +-60\.00 +60\.0%/);
      expect(text).toMatch(/B +Living +-30\.00 +30\.0%/);
      expect(text).toContain('Spending: -100.00');
      expect(text).toContain('Money in: 5.00');
      expect(text).toContain('Net:      -95.00');
      expect(text).toContain('Categories shown: 2 of 4');
      expect((await ask(registerSpendingByCategory, range)).text).toMatch(/Categories shown: 4$/);
    });

    it.each([0, -1, 1.5])('refuses a limit of %s', async (limit) => {
      const reply = await ask(registerSpendingByCategory, { limit });
      expect(reply.isError).toBe(true);
      expect(reply.text).toMatch(/limit must be a whole number/);
      expect((await ask(registerGetTransactions, { limit })).text).toMatch(/whole number/);
    });
  });

  describe('a month that has not ended', () => {
    const steady = async (name: string) => {
      await fresh(name, ['Food']);
      await add([
        [`${NOW}-01`, -5000, 'Food'],
        [`${LAST}-10`, -60000, 'Food'],
        [`${BEFORE}-10`, -60000, 'Food'],
        [`${THIRD}-10`, -60000, 'Food'],
      ]);
    };

    it('is not in the average nor the trend of category_trends', async () => {
      await steady('trend');
      const { text } = await ask(registerCategoryTrends, { category: 'Food', months: 4 });
      expect(text).toContain('Average: -600.00');
      expect(text).toMatch(/Trend: Stable/);
      expect(text).toContain(`The average and the trend leave out ${NOW}, which has not ended.`);

      const top = (await ask(registerCategoryTrends, { months: 4 })).text;
      expect(top).toMatch(/Food +Avg: +-600\.00 +Latest: +-50\.00 +Change: -91\.7% \(in progress\)/);
      expect(top).toContain(`Averages leave out ${NOW}, which has not ended.`);

      const alone = (await ask(registerCategoryTrends, { category: 'Food', months: 1 })).text;
      expect(alone).not.toMatch(/Average:/);
      expect(alone).toMatch(/has ended yet, so there is no average/);
      expect((await ask(registerCategoryTrends, { months: 1 })).text).toMatch(/Avg: +-- /);
    });

    it('says nothing of it about a window that ended', async () => {
      const args = { category: 'Food', months: 3, month: LAST };
      const { text } = await ask(registerCategoryTrends, args);
      expect(text).toContain('Average: -600.00');
      expect(text).not.toMatch(/has not ended|in progress/);
    });

    it('is not in the averages of monthly_summary nor get_category_balance', async () => {
      const summary = (await ask(registerMonthlySummary, { months: 4 })).text;
      expect(summary).toMatch(new RegExp(`${NOW} \\(in progress\\) .*-50\\.00`));
      expect(summary).toContain('Average Expenses: -600.00');
      expect(summary).toContain(`Averages leave out ${NOW}`);
      const balance = (await ask(registerGetCategoryBalance, { category: 'Food', months: 4 })).text;
      expect(balance).toContain('3-month avg spent: -600.00');
      const alone = 'No month here has ended yet, so there is no average.';
      expect((await ask(registerMonthlySummary, { months: 1 })).text).toContain(alone);
      const one = (await ask(registerGetCategoryBalance, { category: 'Food', months: 1 })).text;
      expect(one).toContain(alone);
    });
  });

  describe('the months before anything was recorded', () => {
    const late = async (name: string) => {
      await fresh(name, ['Food', 'Fun']);
      await add([
        [`${THIRD}-10`, -10000, 'Fun'],
        // Nothing for Food here in between, which is a real zero.
        [`${BEFORE}-10`, -60000, 'Food'],
        [`${LAST}-10`, -20000, 'Food'],
      ]);
      // Further back than the budget would go by itself.
      await api.setBudgetAmount(MONTHS[4], ids.Fun, 0);
    };

    it('are left out of the averages, which say where they start', async () => {
      await late('leading');
      const summary = (await ask(registerMonthlySummary, { months: 24 })).text;
      expect(summary).toMatch(new RegExp(`${MONTHS[4]} +0\\.00`));
      expect(summary).toContain('Average Expenses: -300.00');
      expect(summary).toContain(`Averages start in ${THIRD}, the first month with activity.`);
      const food = (await ask(registerGetCategoryBalance, { category: 'Food', months: 24 })).text;
      expect(food).toContain('2-month avg spent: -400.00');
      expect(food).toContain(`Averages start in ${BEFORE}`);
    });

    it('a quiet month counts, in the middle or at the start of a short window', async () => {
      await late('quiet');
      const args = { category: 'Fun', months: 3 };
      const fun = (await ask(registerGetCategoryBalance, args)).text;
      expect(fun).toContain('2-month avg spent: 0.00');
      expect(fun).not.toContain('Averages start');
      // Budgeted and not spent is activity as well.
      await api.setBudgetAmount(THIRD, ids.Food, 5000);
      const food = (await ask(registerGetCategoryBalance, { category: 'Food', months: 24 })).text;
      expect(food).toContain('3-month avg spent: -266.67');
    });

    it('give no average when everything recorded is from this month', async () => {
      await fresh('first-month', ['Food']);
      await add([[`${NOW}-01`, -50000, 'Food']]);
      for (const register of [registerMonthlySummary, registerGetCategoryBalance]) {
        const { text } = await ask(register, { category: 'Food', months: 3 });
        expect(text).toContain(`no average yet: the first month with activity is ${NOW}`);
        expect(text).not.toMatch(/avg spent|Average Income/);
      }
    });

    it('give none for a window that ends before anything was recorded', async () => {
      await fresh('before-first', ['Food']);
      await add([[`${LAST}-01`, -50000, 'Food']]);
      const { text } = await ask(registerGetCategoryBalance, {
        category: 'Food',
        months: 2,
        month: BEFORE,
      });
      expect(text).toContain(`the first month with activity is ${LAST}, after these`);
    });

    it('do not hide the average when nothing was ever recorded', async () => {
      await fresh('never', ['Food']);
      const { text } = await ask(registerGetCategoryBalance, { category: 'Food', months: 2 });
      expect(text).toContain('1-month avg spent: 0.00');
    });
  });

  describe('monthly_summary', () => {
    it('shows the months there are when the window starts before the budget', async () => {
      await fresh('short', ['Food']);
      await add([[`${LAST}-10`, -60000, 'Food']]);
      const reply = await ask(registerMonthlySummary, { months: 24 });
      expect(reply.isError).toBeFalsy();
      expect(reply.text).toMatch(new RegExp(`${LAST} .*-600\\.00`));
      expect(reply.text).toMatch(/before this budget starts and were left out: /);
    });

    it.each([0, 1.5, -2])('refuses %s months', async (months) => {
      const reply = await ask(registerMonthlySummary, { months });
      expect(reply.isError).toBe(true);
      expect(reply.text).toMatch(/whole number of at least 1/);
    });
  });

  describe.each(['envelope', 'tracking'])('a category for income, in a budget of type %s', (type) => {
    it('shows what was received', async () => {
      await fresh(`income-${type}`, []);
      const internal = (
        (await vi.importActual('@actual-app/api')) as {
          internal: { send: (name: string, args: unknown) => Promise<unknown> };
        }
      ).internal;
      await internal.send('preferences/save', { id: 'budgetType', value: type });
      const group = (await api.getCategoryGroups()).find((g) => g.is_income)!;
      const salary = await api.createCategory({
        name: 'Salary',
        group_id: group.id,
        is_income: true,
      } as never);
      await api.addTransactions(account, [
        { date: `${LAST}-03`, amount: 300000, category: salary },
        { date: `${BEFORE}-03`, amount: 200000, category: salary },
      ] as never);

      const balance = await ask(registerGetCategoryBalance, { category: 'Salary', months: 3 });
      expect(balance.text).toMatch(/Month +Budgeted +Received/);
      expect(balance.text).toMatch(new RegExp(`${LAST} .* 3,000.00`));
      expect(balance.text).toContain('2-month avg received: 2,500.00');

      const trend = await ask(registerCategoryTrends, { category: 'Salary', months: 3 });
      expect(trend.text).toContain('Income Trends: Salary');
      expect(trend.text).toMatch(new RegExp(`${LAST} +3,000.00 +\\+50.0%`));
      expect(trend.text).toContain('Average: 2,500.00');
      expect(balance.text + trend.text).not.toMatch(/NaN|undefined/);
    });
  });

  it('income filed in a spending group is the same figure in the three tools', async () => {
    await fresh('misfiled', ['Food']);
    const group = (await api.getCategoryGroups()).find((g) => g.is_income)!;
    ids.Salary = await api.createCategory({
      name: 'Salary',
      group_id: group.id,
      is_income: true,
    } as never);
    await api.updateCategory(ids.Salary, { group_id: living } as never);
    await add([
      [`${LAST}-02`, 500000, 'Salary'],
      [`${LAST}-03`, -20000, 'Food'],
    ]);
    const month = (await ask(registerGetBudgetMonth, { month: LAST })).text;
    expect(month).toContain('Total Income: 5,000.00');
    expect(month).toContain('Total Spent: -200.00');
    expect((await ask(registerMonthlySummary, { months: 2 })).text).toMatch(
      new RegExp(`${LAST} +5,000\\.00 +-200\\.00 +4,800\\.00 +96\\.0%`),
    );
    expect((await ask(registerGetBudgetSummary, { month: LAST })).text).toMatch(/5,000\.00/);
  });

  describe('only an end date', () => {
    it('starts in the month of that date', async () => {
      await fresh('ends', ['Food']);
      await add([[`${BEFORE}-05`, -1234, 'Food']]);
      const end_date = `${BEFORE}-20`;
      for (const tool of [registerGetTransactions, registerSpendingByCategory]) {
        const { text } = await ask(tool, { end_date });
        expect(text).toContain(`${BEFORE}-01 to ${end_date}`);
        expect(text).toContain('-12.34');
      }
      const history = (await ask(registerBalanceHistory, { account: 'Checking', end_date })).text;
      expect(history).toMatch(new RegExp(`${BEFORE}-05 +-12\\.34`));
    });

    it('a range the wrong way round is refused', async () => {
      const range = { start_date: '2026-05-02', end_date: '2026-05-01' };
      const tools = [registerGetTransactions, registerSpendingByCategory, registerBalanceHistory];
      for (const tool of tools) {
        const reply = await ask(tool, { account: 'Checking', ...range });
        expect(reply.isError).toBe(true);
        expect(reply.text).toMatch(/2026-05-02 is after end_date 2026-05-01/);
      }
    });
  });

  describe('balance_history', () => {
    it.each([
      ['today', 0, '1,000.00'],
      ['after the last row', 20, '700.00'],
      ['before today', -3, '1,500.00'],
    ])('ends %s with the balance of that day', async (_what, days, last) => {
      await fresh('history', ['Food']);
      await add([
        [inDays(-10), 150000],
        [inDays(-1), -50000],
        [inDays(7), -30000],
      ]);
      const { text } = await ask(registerBalanceHistory, {
        account: 'Checking',
        start_date: inDays(-20),
        end_date: inDays(days),
      });
      const dates = text.split('\n').filter((line) => /^\d{4}-/.test(line));
      expect(dates[0]).toMatch(/ 0\.00 +--/);
      expect(dates.at(-1)).toContain(` ${last} `);
    });
  });

  describe('budget_vs_actual', () => {
    it('says so when no group matches', async () => {
      await fresh('groups', ['Food']);
      await add([[`${LAST}-05`, -1000, 'Food']]);
      const reply = await ask(registerBudgetVsActual, { month: LAST, group: 'Livng' });
      expect(reply.isError).toBe(true);
      expect(reply.text).toMatch(/No spending group matches "Livng"\. Available: .*Living/);
      for (const group of ['livi', ' Living ', '', undefined]) {
        const { text } = await ask(registerBudgetVsActual, { month: LAST, group });
        expect(text).toContain('Over budget: 1 categories (total: -10.00)');
      }
    });
  });

  it('the total of get_transactions is of everything that matched', async () => {
    await fresh('total', ['Food']);
    await add([
      [`${LAST}-05`, -1000],
      [`${LAST}-04`, -2000],
      [`${LAST}-03`, -4000],
    ]);
    const range = { start_date: `${LAST}-01`, end_date: `${LAST}-28` };
    const { text } = await ask(registerGetTransactions, { ...range, limit: 2 });
    expect(text).toContain('Total of all 3: -70.00 (the 2 shown: -30.00)');
    expect((await ask(registerGetTransactions, range)).text).toMatch(/^Total: -70\.00$/m);
  });
});
