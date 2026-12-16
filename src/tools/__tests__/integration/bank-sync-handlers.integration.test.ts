import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('../../../connection.js', async () => {
  // Read through to the real module per call: the internal context only
  // exists after `api.init()`.
  const real = await vi.importActual<typeof import('@actual-app/api')>('@actual-app/api');
  return {
    ensureConnection: vi.fn().mockResolvedValue(undefined),
    getInternal: () => (real as unknown as { internal: unknown }).internal,
  };
});

import { initTestEngine, shutdownTestEngine, createFreshBudget, api } from './actual-engine.js';
import { linkedAccounts, syncEachAccount } from '../../../utils/bank-sync-report.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';

/**
 * The engine side of #300, which the reply tests stub.
 *
 * `run_bank_sync` calls the engine's own handlers instead of `runBankSync`,
 * which throws away every account but the first failing one. Those handlers
 * are internal, so a library update could rename them or change what they
 * return without anything in this repository changing. This is what would
 * notice. There is no bank to link in the harness, so what is checked is
 * the contract: the query, the handler's name, and the shape it answers with.
 */
describe.skipIf(skip)('the engine handlers run_bank_sync relies on (#300)', () => {
  let plain = '';
  let linkedId = '';

  beforeAll(async () => {
    await initTestEngine();
    await createFreshBudget(async () => {
      plain = await api.createAccount({ name: 'Plain', offbudget: false } as never, 0);
      linkedId = await api.createAccount({ name: 'Linked', offbudget: false } as never, 0);
      await api.createAccount({ name: 'Linked off budget', offbudget: true } as never, 0);
    }, 'bank-sync-handlers');
    // The engine's own fields, written the way a link writes them. No bank
    // row is behind it, so the sync below has nothing to call.
    const accounts = await api.getAccounts();
    for (const a of accounts.filter((x) => x.name.startsWith('Linked'))) {
      await api.updateAccount(a.id, { account_sync_source: 'goCardless', account_id: 'x' } as never);
    }
  }, 60_000);

  afterAll(async () => {
    await shutdownTestEngine();
  });

  it('reads the linked accounts, on budget first, and not the others', async () => {
    const found = await linkedAccounts();

    expect(found.map((a) => a.name)).toEqual(['Linked', 'Linked off budget']);
    expect(found.every((a) => a.source === 'goCardless')).toBe(true);
    expect(found.some((a) => a.id === plain)).toBe(false);
  });

  it('gets an answer per account from accounts-bank-sync, without a throw', async () => {
    const [result] = await syncEachAccount([{ id: linkedId, name: 'Linked', source: 'goCardless' }]);

    // No bank row behind the link, so the engine skips it: nothing came in,
    // and nothing failed. What matters is that the handler exists under this
    // name and answers in the shape the reply reads.
    expect(result.error).toBeUndefined();
    expect(result.outcome).toEqual({
      newTransactions: [],
      matchedTransactions: [],
      updatedAccounts: [],
    });
  });
});
