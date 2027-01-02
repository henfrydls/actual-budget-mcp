import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});
vi.mock('../../../connection.js', () => ({
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import { initTestEngine, shutdownTestEngine, createFreshBudget, api } from './actual-engine.js';
import { registerAllTools } from '../../index.js';

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;

/** The same 20.00 from Bank to Cash, through each tool that can write it. */
const ROUTES: Array<[string, (rest: Record<string, unknown>) => Record<string, unknown>]> = [
  ['create_transfer', (rest) => ({ from_account: 'Bank', to_account: 'Cash', amount: 20, ...rest })],
  ['create_transaction', (rest) => ({ account: 'Bank', payee: 'Cash', amount: -20, ...rest })],
  [
    'create_transactions',
    ({ allow_duplicate, ...rest }) => ({
      transactions: [{ account: 'Bank', payee: 'Cash', amount: -20, ...rest }],
      allow_duplicate,
    }),
  ],
];

describe.skipIf(process.env.SKIP_ACTUAL_INTEGRATION === '1').each(ROUTES)(
  'a transfer that may be recorded already, with %s',
  (tool, args) => {
    const tools = new Map<string, Handler>();
    let bank = '';
    let cash = '';
    const send = async (rest: Record<string, unknown> = {}) =>
      (await tools.get(tool)!(args({ date: '2026-09-05', ...rest }))).content[0].text;
    const row = (account: string, date: string, amount: number, payee_name: string) =>
      api.addTransactions(account, [{ date, amount, payee_name }] as never);
    const count = async () =>
      (await api.getTransactions(bank, '2026-01-01', '2026-12-31')).length +
      (await api.getTransactions(cash, '2026-01-01', '2026-12-31')).length;

    beforeAll(async () => {
      await initTestEngine();
      registerAllTools({
        tool: (...a: unknown[]) => tools.set(a[0] as string, a.at(-1) as Handler),
      } as never);
    }, 60_000);
    afterAll(shutdownTestEngine);
    beforeEach(async () => {
      await createFreshBudget(async () => {
        bank = await api.createAccount({ name: 'Bank' } as never, 0);
        cash = await api.createAccount({ name: 'Cash' } as never, 0);
      }, 'clash');
    });

    it('a repeated call names the transfer, whatever else has the same amount', async () => {
      await send();
      await row(bank, '2026-09-04', -2000, 'Coffee');
      await row(cash, '2026-09-06', 2000, 'Refund');

      const text = await send();
      expect(await count()).toBe(4);
      expect(text).toMatch(/already exists|it is this same transfer/);
      const at = ['same transfer', '2026-09-04', '2026-09-06'].map((part) => text.indexOf(part));
      expect(at.every((i) => i >= 0)).toBe(true);
      expect(at).toEqual([...at].sort((a, b) => a - b));
      expect(text).toContain('allow_duplicate');
    });

    it('stops at the payment the bank brought in a day before', async () => {
      await row(bank, '2026-09-04', -2000, 'Imported');
      const text = await send();
      expect(await count()).toBe(1);
      expect(text).toContain('2026-09-04');

      // The way out it gives works.
      const id = /id: ([\w-]+)/.exec(text)![1];
      const payee = /payee: "([\w-]+)"/.exec(text)![1];
      await tools.get('update_transaction')!({ transaction_id: id, payee });
      expect(await count()).toBe(2);
      expect(await send({ date: '2026-09-04' })).toMatch(/already/);
    });

    it('with both sides imported, offers to do nothing', async () => {
      await row(bank, '2026-09-05', -2000, 'Out');
      await row(cash, '2026-09-06', 2000, 'In');
      const text = await send();
      expect(await count()).toBe(2);
      expect(text).toContain('2026-09-05');
      expect(text).toContain('2026-09-06');
      expect(text).not.toContain('update_transaction');
    });

    it('goes ahead with allow_duplicate, and when nothing is close', async () => {
      await row(bank, '2026-09-03', -2000, 'Two days before');
      await send();
      expect(await count()).toBe(3);
      await send({ allow_duplicate: true });
      expect(await count()).toBe(5);
    });
  },
);
