import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

vi.mock('@actual-app/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@actual-app/api')>();
  return { ...actual, sync: vi.fn().mockResolvedValue(undefined) };
});

vi.mock('../../../connection.js', () => ({
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import { initTestEngine, shutdownTestEngine, createFreshBudget, api } from './actual-engine.js';
import { registerUpdateTransaction } from '../../write/update-transaction.js';
import { withSchemaHint } from '../../../utils/schema-hint.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';
const DATE = '2026-06-05';

type Row = {
  id: string; amount: number; category: string | null; notes: string | null;
  subtransactions?: Row[];
};

/** #305, over the protocol, because `null` has to survive the input schema. */
describe.skipIf(skip)('update_transaction with category: null (#305)', () => {
  let client: Client;
  let checking = '';
  let savings = '';
  let fund = '';
  let food = '';
  let home = '';

  beforeAll(async () => {
    await initTestEngine();
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerUpdateTransaction(withSchemaHint(server));
    client = new Client({ name: 'test', version: '0.0.0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
  }, 60_000);

  afterAll(async () => {
    await client.close();
    await shutdownTestEngine();
  });

  async function budget() {
    await createFreshBudget(async () => {
      checking = await api.createAccount({ name: 'Checking' } as never, 0);
      savings = await api.createAccount({ name: 'Savings' } as never, 0);
      fund = await api.createAccount({ name: 'Fund', offbudget: true } as never, 0);
      const group = await api.createCategoryGroup({ name: 'G' } as never);
      food = await api.createCategory({ name: 'Food', group_id: group } as never);
      home = await api.createCategory({ name: 'Home', group_id: group } as never);
    });
  }

  const add = (row: object, runTransfers = false) =>
    api.addTransactions(checking, [{ date: DATE, ...row }] as never, { learnCategories: false, runTransfers });
  const rows = async () => (await api.getTransactions(checking, DATE, DATE)) as unknown as Row[];
  const payeeOf = async (account: string) =>
    (await api.getPayees()).find((p) => p.transfer_acct === account)!.id;
  const update = async (args: object) => {
    const reply = (await client.callTool({ name: 'update_transaction', arguments: args as never })) as {
      content: Array<{ text: string }>; isError?: boolean;
    };
    return { text: reply.content[0].text, isError: Boolean(reply.isError) };
  };

  it('removes the category and changes nothing else', async () => {
    await budget();
    await add({ amount: -1200, payee_name: 'Shop', category: food, notes: 'lunch' });
    const [before] = await rows();
    expect(before.category).toBe(food);

    const reply = await update({ transaction_id: before.id, category: null });

    expect(reply.isError).toBe(false);
    expect(reply.text).toMatch(/now uncategorized/);
    expect(await rows()).toEqual([{ ...before, category: null }]);
  });

  it('removes it from one part of a split, keeping the amounts', async () => {
    await budget();
    await add({
      amount: -4000, payee_name: 'Shop',
      subtransactions: [{ amount: -1500, category: food }, { amount: -2500, category: home }],
    });
    const part = (await rows())[0].subtransactions!.find((s) => s.category === food)!;

    expect((await update({ transaction_id: part.id, category: null })).isError).toBe(false);

    const parts = (await rows())[0].subtransactions!;
    expect(parts.map((s) => [s.amount, s.category])).toEqual(
      expect.arrayContaining([[-1500, null], [-2500, home]]),
    );
  });

  it('refuses a split parent, and creates or changes nothing', async () => {
    await budget();
    await add({
      amount: -4000, payee_name: 'Shop',
      subtransactions: [{ amount: -1500, category: food }, { amount: -2500, category: home }],
    });
    const before = await rows();

    const reply = await update({ transaction_id: before[0].id, category: null, notes: 'x' });

    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/categories are on its parts/);
    expect(await rows()).toEqual(before);
  });

  it('refuses a transfer between two on-budget accounts', async () => {
    await budget();
    await add({ amount: -1000, payee: await payeeOf(savings) }, true);
    const before = await rows();

    const reply = await update({ transaction_id: before[0].id, category: null });

    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/transfer between Checking and Savings/);
    expect(await rows()).toEqual(before);
  });

  it('removes it from a transfer that leaves the budget, which does carry one', async () => {
    await budget();
    await add({ amount: -1000, payee: await payeeOf(fund), category: food }, true);
    const [before] = await rows();
    expect(before.category).toBe(food);

    expect((await update({ transaction_id: before.id, category: null })).isError).toBe(false);

    const [after] = await rows();
    expect(after).toEqual({ ...before, category: null });
  });

  it('allows it when the same call turns a transfer into a purchase', async () => {
    await budget();
    await add({ amount: -1000, payee: await payeeOf(savings) }, true);
    const [before] = await rows();

    expect((await update({ transaction_id: before.id, category: null, payee: 'Shop' })).isError).toBe(false);
    expect((await rows())[0].category).toBeNull();
    expect(await api.getTransactions(savings, DATE, DATE)).toHaveLength(0);
  });

  it('still refuses a call with nothing to change', async () => {
    const reply = await update({ transaction_id: 'x' });
    expect(reply.isError).toBe(true);
    expect(reply.text).toMatch(/No fields to update/);
  });

  it('tells the client that null is allowed', async () => {
    const tool = (await client.listTools()).tools.find((t) => t.name === 'update_transaction')!;
    expect(JSON.stringify(tool.inputSchema.properties!.category)).toMatch(/"null"/);
    expect(tool.inputSchema.required).toEqual(['transaction_id']);
  });
});
