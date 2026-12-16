import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

// The real engine, with api.sync() neutralised: there is no server to push to
// in local mode and it errors. Everything else stays real, which is the point.
vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});

// `getInternal` points at the harness engine, so reading the currency goes
// through the engine's own preference handler rather than a stub. That handler
// is the only way to read the synced store, and the whole fix hangs off what it
// answers.
vi.mock('../../../connection.js', async () => {
  const harness = await import('./actual-engine.js');
  return {
    ensureConnection: vi.fn().mockResolvedValue(undefined),
    getInternal: () => harness.testInternal(),
  };
});

import { initTestEngine, shutdownTestEngine, createFreshBudget, api } from './actual-engine.js';
import {
  refreshBudgetDecimalPlaces,
  resetBudgetDecimalPlaces,
  budgetDecimalPlaces,
} from '../../../utils/currency.js';
import { createTransaction, registerCreateTransaction } from '../../write/create-transaction.js';
import { createRuleFromInput } from '../../write/create-rule.js';
import { withCurrentCurrency } from '../../../utils/currency.js';
import { getTransactionsReport } from '../../read/get-transactions.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';

/**
 * Amounts in a currency with no decimal places, on Actual 26.12.
 *
 * From 26.12 every amount is stored with two implied decimals whatever the
 * currency (actualbudget/actual#9313): ¥100 is `10000`, the same as $100.00,
 * and the currency's decimal count only decides how many digits are shown.
 * Until 0.12.0 this server converted with the currency's own count (#141),
 * which matched how 26.11 treated budget cells and is a hundred times off
 * against 26.12:
 *
 *   asked to spend 100   stored -100     the 26.12 app shows ¥-1
 *
 * It is not a display problem: the wrong number is what gets written. So the
 * check is on what the engine holds afterwards, not only on the reply text,
 * and it runs against the real engine.
 */
describe.skipIf(skip)('amounts in a currency with no decimal places (#141, Actual 26.12)', () => {
  beforeAll(async () => {
    await initTestEngine();
  }, 60_000);

  afterAll(async () => {
    await shutdownTestEngine();
    resetBudgetDecimalPlaces();
  });

  /** A fresh budget in `code`, with one on-budget account. */
  async function budgetIn(code: string | undefined): Promise<string> {
    let accountId = '';
    await createFreshBudget(async () => {
      accountId = (await api.createAccount({ name: 'Checking', offbudget: false } as never, 0)) as string;
    });
    if (code) await api.setPreference('defaultCurrencyCode', code);
    await refreshBudgetDecimalPlaces();
    return accountId;
  }

  /** What the engine holds for the account, newest row first. */
  async function storedAmounts(accountId: string): Promise<number[]> {
    // A read straight after a write can answer from before it, so this asks
    // until the row is there rather than once.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const rows = (await api.getTransactions(accountId, '2000-01-01', '2100-01-01')) as {
        amount: number;
      }[];
      if (rows.length > 0) return rows.map((row) => row.amount);
    }
    return [];
  }

  it('says a yen rule amount and the figure it is stored as', async () => {
    // `create_rule` prints the stored integer beside the figure, because that
    // reading is what #183 was about. Since 26.12 a yen is stored at two
    // implied decimals like any other currency, so the two differ here too,
    // and the figure is shown without decimals.
    await budgetIn('JPY');

    const lines = await createRuleFromInput({
      condition_field: 'notes',
      condition_op: 'is',
      condition_value: 'ramen',
      action_field: 'amount',
      action_value: '-980',
    });
    expect(lines.join('\n')).toContain('-980, stored as -98000');

    const big = await createRuleFromInput({
      condition_field: 'notes',
      condition_op: 'is',
      condition_value: 'rent',
      action_field: 'amount',
      action_value: '1500',
    });
    expect(big.join('\n')).toContain('1,500, stored as 150000');

    // A fraction of a yen is kept as written, the way the 26.12 app keeps
    // one typed into an amount, and shown because it is there.
    const fraction = await createRuleFromInput({
      condition_field: 'notes',
      condition_op: 'is',
      condition_value: 'odd',
      action_field: 'amount',
      action_value: '-980.5',
    });
    expect(fraction.join('\n')).toContain('-980.50, stored as -98050');
  });

  it('writes a yen at the scale the engine stores every currency at', async () => {
    const accountId = await budgetIn('JPY');
    expect(budgetDecimalPlaces(), 'the budget currency was not picked up').toBe(0);

    await createTransaction({
      account: 'Checking',
      amount: -100,
      payee: 'Ramen',
      date: '2026-10-12',
    } as never);

    // ¥-100, at two implied decimals. 0.12.0 wrote -100, which 26.12 shows as ¥-1.
    expect(await storedAmounts(accountId)).toEqual([-10_000]);
  });

  it('reports a yen amount as the figure the app shows', async () => {
    const accountId = await budgetIn('JPY');
    // Written through the engine, as a bank import would arrive: 1,000 yen.
    await api.addTransactions(accountId, [
      { date: '2026-10-12', amount: -100_000, payee_name: 'Bookshop', cleared: true } as never,
    ]);

    const text = await getTransactionsReport({ account: 'Checking', start_date: '2026-10-01', end_date: '2026-10-31', limit: 5 } as never);
    expect(text).toContain('-1,000');
    expect(text, 'a currency with no decimals should not be printed with any').not.toContain(
      '1,000.00',
    );
    // 0.12.0 read this row as a hundred times larger.
    expect(text).not.toContain('100,000');
  });

  it('filters by an amount in the same units it stores', async () => {
    // The bounds are converted at the scale the rows are stored at, or a row
    // of 1,000 would not come back for a floor of 500 and the reply would
    // read as if the account held nothing.
    const accountId = await budgetIn('JPY');
    await api.addTransactions(accountId, [
      { date: '2026-10-12', amount: -100_000, payee_name: 'Bookshop', cleared: true } as never,
    ]);

    const found = await getTransactionsReport({
      account: 'Checking',
      start_date: '2026-10-01',
      end_date: '2026-10-31',
      max_amount: -500,
      limit: 5,
    } as never);
    expect(found).toContain('Bookshop');

    // And the other side of the bound still excludes it.
    const excluded = await getTransactionsReport({
      account: 'Checking',
      start_date: '2026-10-01',
      end_date: '2026-10-31',
      min_amount: -500,
      limit: 5,
    } as never);
    expect(excluded).not.toContain('Bookshop');
  });

  it('leaves a two decimal currency exactly as it was', async () => {
    const accountId = await budgetIn('USD');
    expect(budgetDecimalPlaces()).toBe(2);

    await createTransaction({
      account: 'Checking',
      amount: -12.34,
      payee: 'Shop',
      date: '2026-10-12',
    } as never);

    expect(await storedAmounts(accountId)).toEqual([-1234]);
  });

  it('picks up a currency changed while the server is running', async () => {
    // Through the registered tool, which is where the refresh is wrapped, and
    // with nothing calling it by hand.
    const accountId = await budgetIn('USD');

    await api.setPreference('defaultCurrencyCode', 'JPY');

    let handler: ((input: unknown) => Promise<unknown>) | undefined;
    registerCreateTransaction(
      withCurrentCurrency({
        tool: (...a: unknown[]) => {
          handler = a.at(-1) as (input: unknown) => Promise<unknown>;
        },
      }) as never,
    );
    await handler!({ account: 'Checking', amount: -100, payee: 'Ramen', date: '2026-10-12' });

    // The currency is read again for how the reply shows amounts; what is
    // stored does not depend on it any more.
    expect(budgetDecimalPlaces(), 'the write did not re-read the currency').toBe(0);
    expect(await storedAmounts(accountId)).toEqual([-10_000]);
  });

  it('treats a budget with no currency set the way it always did', async () => {
    // Which is every budget whose owner never opened that setting, so this is
    // the path almost everyone is on and it has to be the unchanged one.
    const accountId = await budgetIn(undefined);
    expect(budgetDecimalPlaces()).toBe(2);

    await createTransaction({
      account: 'Checking',
      amount: -12.34,
      payee: 'Shop',
      date: '2026-10-12',
    } as never);

    expect(await storedAmounts(accountId)).toEqual([-1234]);
  });
});
