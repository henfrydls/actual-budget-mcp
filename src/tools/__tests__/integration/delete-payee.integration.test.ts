import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});
vi.mock('../../../connection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../connection.js')>()),
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import { api, createFreshBudget, initTestEngine, shutdownTestEngine } from './actual-engine.js';
import { registerDeletePayee } from '../../write/delete-payee.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';
type Reply = { isError?: boolean; content: Array<{ text: string }> };

/** The engine ignores the deletion of an account's payee without an error. */
describe.skipIf(skip)('delete_payee', () => {
  let handler: (args: unknown) => Promise<Reply>;
  let savings = '';
  let shop = '';

  const call = async (args: object) => {
    const reply = await handler(args);
    return { text: reply.content[0].text, isError: Boolean(reply.isError) };
  };

  beforeAll(async () => {
    await initTestEngine();
    registerDeletePayee({ tool: (...args: unknown[]) => (handler = args.at(-1) as never) } as never);
  });

  beforeEach(async () => {
    await createFreshBudget(async () => {
      savings = await api.createAccount({ name: 'Savings' } as never, 0);
      shop = await api.createPayee({ name: 'Shop' } as never);
    });
  });

  afterAll(async () => {
    await shutdownTestEngine();
  });

  it('refuses the payee of an account, in the preview and when confirmed', async () => {
    const before = await api.getPayees();
    const own = before.find((p) => p.transfer_acct === savings)!;

    for (const payee of ['Savings', own.id]) {
      for (const rest of [{}, { confirm: true, confirm_name: 'Savings' }]) {
        const reply = await call({ payee, ...rest });
        expect(reply.isError).toBe(true);
        expect(reply.text).toMatch(/stands for your account.*nothing was deleted/);
      }
    }
    expect(await api.getPayees()).toEqual(before);

    // Why it is refused here. If the engine starts to delete it, or to say no,
    // this is where it shows.
    await api.deletePayee(own.id);
    expect(await api.getPayees()).toEqual(before);
  });

  it('deletes an ordinary one, also when an account has the same name', async () => {
    expect(await call({ payee: 'Shop', confirm: true, confirm_name: 'Shop' })).toEqual({
      text: 'Payee "Shop" deleted.',
      isError: false,
    });
    expect((await api.getPayees()).some((p) => p.id === shop)).toBe(false);

    const twin = await api.createPayee({ name: 'Savings' } as never);
    const reply = await call({ payee: twin, confirm: true, confirm_name: 'Savings' });
    expect(reply.isError).toBe(false);
    const left = (await api.getPayees()).filter((p) => p.name === 'Savings');
    expect(left.map((p) => p.transfer_acct)).toEqual([savings]);
  });
});
