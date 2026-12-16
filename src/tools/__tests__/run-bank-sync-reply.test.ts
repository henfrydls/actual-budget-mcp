import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@actual-app/api', () => ({
  default: {},
  getAccounts: vi.fn(),
  getPayees: vi.fn(),
  getTransactions: vi.fn(),
  runBankSync: vi.fn(),
  runQuery: vi.fn(),
  q: vi.fn(() => ({
    filter: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
  })),
  sync: vi.fn().mockResolvedValue(undefined),
  utils: {
    amountToInteger: (a: number) => Math.round(a * 100),
    integerToAmount: (c: number) => c / 100,
  },
}));

const send = vi.fn();
/** The calls into the engine's sync handlers, leaving out any other internal read. */
const syncCalls = () =>
  send.mock.calls.filter((c) => c[0] === 'accounts-bank-sync' || c[0] === 'simplefin-batch-sync');
vi.mock('../../connection.js', () => ({
  ensureConnection: vi.fn().mockResolvedValue(undefined),
  getInternal: () => ({ send }),
}));

import * as api from '@actual-app/api';
import { registerRunBankSync } from '../write/run-bank-sync.js';

type Handler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
}>;

function handlerFor(): Handler {
  let handler: Handler | undefined;
  registerRunBankSync({
    tool: (...a: unknown[]) => {
      handler = a.at(-1) as Handler;
    },
  } as never);
  return handler as Handler;
}

const today = new Date().toISOString().slice(0, 10);

/** The rows `linkedAccounts` reads, as the engine answers them. */
function linked(rows: Array<{ id: string; name: string; account_sync_source: string }>) {
  vi.mocked(api.runQuery).mockResolvedValue({ data: rows } as never);
}

const ok = (ids: string[] = [], matched: string[] = [], account?: string) => ({
  errors: [],
  newTransactions: ids,
  matchedTransactions: matched,
  updatedAccounts: ids.length && account ? [account] : [],
});

/** A provider error, shaped the way `handleSyncError` shapes one. */
const providerError = (id: string, name: string) => ({
  errors: [
    {
      type: 'SyncError',
      accountId: id,
      message: `Failed syncing account "${name}."`,
      category: 'ITEM_ERROR',
      code: 'ITEM_LOGIN_REQUIRED',
    },
  ],
  newTransactions: [],
  matchedTransactions: [],
  updatedAccounts: [],
});

/**
 * What `run_bank_sync` answers with (#221), and how it gets past an account
 * that fails (#300).
 *
 * Stubbed because the engine in the harness has no bank to link. The engine
 * handlers it calls are checked against the real engine in
 * `bank-sync-handlers.integration.test.ts`.
 */
describe('what run_bank_sync says afterwards', () => {
  beforeEach(() => {
    vi.mocked(api.getAccounts).mockReset().mockResolvedValue([
      { id: 'a1', name: 'Checking', closed: false },
      { id: 'a2', name: 'Card', closed: false },
      { id: 'a3', name: 'Savings', closed: false },
    ] as never);
    vi.mocked(api.getPayees).mockReset().mockResolvedValue([
      { id: 'p1', name: 'Corner Shop' },
    ] as never);
    vi.mocked(api.getTransactions).mockReset().mockResolvedValue([
      { id: 't1', date: today, amount: -4550, payee: 'p1' },
    ] as never);
    vi.mocked(api.runBankSync).mockReset();
    send.mockReset();
    linked([
      { id: 'a1', name: 'Checking', account_sync_source: 'goCardless' },
      { id: 'a2', name: 'Card', account_sync_source: 'goCardless' },
    ]);
  });

  it('says what came in, for one account', async () => {
    send.mockResolvedValue(ok(['t1'], ['m1', 'm2'], 'a1'));

    const result = await handlerFor()({ account: 'Checking' });

    expect(result.isError).toBeFalsy();
    const text = result.content[0].text;
    expect(text).toContain('Bank sync completed for: Checking');
    expect(text).toContain('1 new transaction, 2 matched to rows already there.');
    expect(text).toContain('Corner Shop');
    expect(send).toHaveBeenCalledWith('accounts-bank-sync', { ids: ['a1'] });
  });

  it("says what went wrong with one account, with the provider's answer", async () => {
    send.mockResolvedValue(providerError('a1', 'Checking'));

    const result = await handlerFor()({ account: 'Checking' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Bank sync failed for Checking.');
    expect(result.content[0].text).toContain('ITEM_ERROR / ITEM_LOGIN_REQUIRED');
  });

  it('says what came in across all of them, one line per account', async () => {
    send.mockImplementation(async (_name: string, args: { ids: string[] }) =>
      args?.ids?.[0] === 'a1' ? ok(['t1'], [], 'a1') : ok(),
    );

    const result = await handlerFor()({});

    expect(result.isError).toBeFalsy();
    const text = result.content[0].text;
    expect(text).toContain('Bank sync completed for 2 linked accounts.');
    expect(text).toContain('  Checking: 1 new, 0 matched.');
    expect(text).toContain('  Card: 0 new, 0 matched.');
    expect(text).toContain('1 new transaction, 0 matched');
    expect(text).toContain('Corner Shop');
  });

  it('keeps going past an account that fails, and says why it failed (#300)', async () => {
    linked([
      { id: 'a1', name: 'Checking', account_sync_source: 'goCardless' },
      { id: 'a2', name: 'Card', account_sync_source: 'goCardless' },
      { id: 'a3', name: 'Savings', account_sync_source: 'goCardless' },
    ]);
    send.mockImplementation(async (name: string, args: { ids: string[] }) => {
      if (name !== 'accounts-bank-sync') return undefined;
      if (args.ids[0] === 'a1') return providerError('a1', 'Checking');
      if (args.ids[0] === 'a2') throw new Error('network down');
      return ok(['t1'], [], 'a3');
    });

    const result = await handlerFor()({});

    // Every account was asked, the failing ones first.
    expect(syncCalls().map((c) => c[1].ids[0])).toEqual(['a1', 'a2', 'a3']);
    expect(result.isError).toBeFalsy();
    const text = result.content[0].text;
    expect(text).toContain('Bank sync ran for 3 linked accounts: 1 synced, 2 failed.');
    expect(text).toContain('  Checking: FAILED.');
    expect(text).toContain('The provider answered: ITEM_ERROR / ITEM_LOGIN_REQUIRED.');
    expect(text).toContain('  Card: FAILED. network down');
    expect(text).toContain('  Savings: 1 new, 0 matched.');
    expect(text).toContain('Corner Shop');
  });

  it('is an error when every account failed, and does not say nothing new came in', async () => {
    send.mockImplementation(async (name: string, args: { ids: string[] }) =>
      name === 'accounts-bank-sync' ? providerError(args.ids[0], args.ids[0]) : undefined,
    );

    const result = await handlerFor()({});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('0 synced, 2 failed');
    expect(result.content[0].text).not.toContain('Nothing new came in');
  });

  it('syncs SimpleFIN accounts in one batch, and the others one at a time', async () => {
    linked([
      { id: 'a1', name: 'Checking', account_sync_source: 'simpleFin' },
      { id: 'a2', name: 'Card', account_sync_source: 'goCardless' },
      { id: 'a3', name: 'Savings', account_sync_source: 'simpleFin' },
    ]);
    send.mockImplementation(async (name: string) =>
      name === 'simplefin-batch-sync'
        ? [
            { accountId: 'a1', res: ok() },
            { accountId: 'a3', res: providerError('a3', 'Savings') },
          ]
        : ok(),
    );

    const text = (await handlerFor()({})).content[0].text;

    expect(send).toHaveBeenCalledWith('simplefin-batch-sync', { ids: ['a1', 'a3'] });
    expect(send).toHaveBeenCalledWith('accounts-bank-sync', { ids: ['a2'] });
    expect(syncCalls()).toHaveLength(2);
    // In the accounts' order, not the order the calls were made in.
    expect(text.indexOf('Checking:')).toBeLessThan(text.indexOf('Card:'));
    expect(text.indexOf('Card:')).toBeLessThan(text.indexOf('Savings:'));
    expect(text).toContain('  Savings: FAILED.');
  });

  it('reports a SimpleFIN batch that failed whole against each of its accounts, and syncs the rest', async () => {
    linked([
      { id: 'a1', name: 'Checking', account_sync_source: 'simpleFin' },
      { id: 'a2', name: 'Card', account_sync_source: 'goCardless' },
    ]);
    send.mockImplementation(async (name: string) => {
      if (name === 'simplefin-batch-sync') throw new Error('SimpleFIN unreachable');
      return ok();
    });

    const text = (await handlerFor()({})).content[0].text;

    expect(text).toContain('  Checking: FAILED. SimpleFIN unreachable');
    expect(text).toContain('  Card: 0 new, 0 matched.');
  });

  it('says nothing new came in when linked accounts synced but found nothing', async () => {
    send.mockResolvedValue(ok());

    const text = (await handlerFor()({})).content[0].text;

    expect(text).toContain('Nothing new came in.');
    expect(text).toContain('2 linked accounts');
  });

  it('says no accounts are linked when there are none', async () => {
    linked([]);

    const text = (await handlerFor()({})).content[0].text;

    expect(text).toContain('No accounts are linked');
    expect(text).not.toContain('Nothing new came in');
    expect(syncCalls(), 'should not call the engine when nothing is linked').toEqual([]);
  });

  it('says a specific unlinked account is not linked', async () => {
    linked([]);

    const text = (await handlerFor()({ account: 'Checking' })).content[0].text;

    expect(text).toContain('Checking is not linked');
    expect(text).toContain('Nothing was synced');
    expect(syncCalls()).toEqual([]);
  });

  it('never goes through runBankSync, which throws away the other accounts', async () => {
    send.mockResolvedValue(ok());

    await handlerFor()({});
    await handlerFor()({ account: 'Checking' });

    expect(api.runBankSync).not.toHaveBeenCalled();
  });
});
