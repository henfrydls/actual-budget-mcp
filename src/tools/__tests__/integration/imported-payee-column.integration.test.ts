import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('../../../connection.js', () => ({
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import { initTestEngine, shutdownTestEngine, createFreshBudget, api } from './actual-engine.js';
import { getTransactionsReport } from '../../read/get-transactions.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';

/** #302, on a row imported the way a bank file or a sync brings it in. */
describe.skipIf(skip)('get_transactions shows the text a transaction arrived with (#302)', () => {
  beforeAll(async () => { await initTestEngine(); }, 60_000);
  afterAll(async () => { await shutdownTestEngine(); });

  it('keeps it after a rule renamed the payee', async () => {
    let account = '';
    await createFreshBudget(async () => {
      account = await api.createAccount({ name: 'Checking' } as never, 0);
    });
    const shop = await api.createPayee({ name: 'Coffee Shop' });
    await api.createRule({
      stage: null, conditionsOp: 'and',
      conditions: [{ field: 'imported_payee', op: 'contains', value: 'coffee' }],
      actions: [{ op: 'set', field: 'payee', value: shop }],
    } as never);
    await api.importTransactions(account, [
      { account, date: '2026-06-05', amount: -500, payee_name: 'sq coffee 0042', imported_payee: 'SQ *COFFEE 0042' },
    ] as never);

    const report = await getTransactionsReport({ start_date: '2026-06-01', end_date: '2026-06-30' });

    const row = report.split('\n').find((l) => l.includes('2026-06-05  '))!;
    expect(row).toContain('Coffee Shop');
    expect(row).toMatch(/SQ \*COFFEE 0042$/);
  });
});
