import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeQ } from './fake-query.js';

vi.mock('@actual-app/api', () => ({
  default: {},
  getAccounts: vi.fn(),
  getAccountBalance: vi.fn(),
  getCategories: vi.fn(),
  getCategoryGroups: vi.fn(),
  getPayees: vi.fn(),
  getRules: vi.fn(),
  getSchedules: vi.fn(),
  getTransactions: vi.fn(),
  runQuery: vi.fn(),
  q: (table: string) => fakeQ(table),
  deleteAccount: vi.fn(),
  deleteCategory: vi.fn(),
  deleteCategoryGroup: vi.fn(),
  deletePayee: vi.fn(),
  deleteRule: vi.fn(),
  deleteTransaction: vi.fn(),
  sync: vi.fn().mockResolvedValue(undefined),
  utils: {
    amountToInteger: (a: number) => Math.round(a * 100),
    integerToAmount: (c: number) => c / 100,
  },
}));

vi.mock('../../connection.js', () => ({
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import * as api from '@actual-app/api';
import { registerDeleteAccount } from '../write/delete-account.js';
import { registerDeleteCategory } from '../write/delete-category.js';
import { registerDeleteCategoryGroup } from '../write/delete-category-group.js';
import { registerDeletePayee } from '../write/delete-payee.js';
import { registerDeleteRule } from '../write/delete-rule.js';
import { registerDeleteTransaction } from '../write/delete-transaction.js';

type Reply = { content: Array<{ text: string }>; isError?: boolean };

function handlerOf(register: (server: never) => void): (args: unknown) => Promise<Reply> {
  let handler: ((args: unknown) => Promise<Reply>) | undefined;
  register({ tool: (...a: unknown[]) => { handler = a.at(-1) as never; } } as never);
  return handler!;
}

const CASES = [
  {
    tool: 'delete_account', register: registerDeleteAccount, remove: 'deleteAccount',
    args: { account: 'Checking' }, name: 'Checking', missing: { account: 'ghost' },
  },
  {
    tool: 'delete_category', register: registerDeleteCategory, remove: 'deleteCategory',
    args: { category: 'Groceries' }, name: 'Groceries', missing: { category: 'ghost' },
  },
  {
    tool: 'delete_category_group', register: registerDeleteCategoryGroup, remove: 'deleteCategoryGroup',
    args: { group: 'Food', transfer_to: 'Travel' }, name: 'Food', missing: { group: 'ghost' },
  },
  {
    tool: 'delete_payee', register: registerDeletePayee, remove: 'deletePayee',
    args: { payee: 'Supermarket' }, name: 'Supermarket', missing: { payee: 'ghost' },
  },
  {
    tool: 'delete_rule', register: registerDeleteRule, remove: 'deleteRule',
    args: { rule_id: 'r1' }, name: undefined, missing: { rule_id: 'ghost' },
  },
  {
    tool: 'delete_transaction', register: registerDeleteTransaction, remove: 'deleteTransaction',
    args: { transaction_id: 't1' }, name: undefined, missing: { transaction_id: 'ghost' },
  },
] as const;

/**
 * #306. A client reads `isError` as "the call failed", so a preview carrying
 * it was retried or abandoned. The flag is for calls that failed.
 */
describe.each(CASES)('$tool: which replies are errors', ({ register, remove, args, name, missing }) => {
  beforeEach(() => {
    const groups = [{ id: 'g1', name: 'Food', categories: [{ id: 'c1', name: 'Groceries', group_id: 'g1' }] }];
    vi.mocked(api.getAccounts).mockReset().mockResolvedValue([{ id: 'a1', name: 'Checking', closed: false }] as never);
    vi.mocked(api.getAccountBalance).mockReset().mockResolvedValue(0 as never);
    vi.mocked(api.getCategories).mockReset().mockResolvedValue([
      { id: 'c1', name: 'Groceries', group_id: 'g1' },
      { id: 'c2', name: 'Travel', group_id: 'g2' },
    ] as never);
    vi.mocked(api.getCategoryGroups).mockReset().mockResolvedValue(groups as never);
    vi.mocked(api.getPayees).mockReset().mockResolvedValue([{ id: 'p1', name: 'Supermarket' }] as never);
    vi.mocked(api.getRules).mockReset().mockResolvedValue([
      { id: 'r1', stage: null, conditionsOp: 'and', conditions: [], actions: [] },
    ] as never);
    vi.mocked(api.getSchedules).mockReset().mockResolvedValue([] as never);
    vi.mocked(api.getTransactions).mockReset().mockResolvedValue([] as never);
    vi.mocked(api.runQuery).mockReset().mockResolvedValue({
      data: [{ id: 't1', date: '2026-08-29', amount: -1200, payee: 'p1', category: 'c1', account: 'a1' }],
    } as never);
    for (const fn of CASES.map((c) => c.remove)) {
      vi.mocked(api[fn]).mockReset().mockResolvedValue((fn === 'deleteRule' ? true : undefined) as never);
    }
    // It goes, as in Actual: the tool reads the payees again to check.
    vi.mocked(api.deletePayee).mockImplementation(async () => {
      vi.mocked(api.getPayees).mockResolvedValue([]);
    });
  });

  it('answers the preview as an ordinary result', async () => {
    const reply = await handlerOf(register)(args);

    expect(reply.content[0].text).toMatch(/^Nothing was deleted\. Review what this would destroy:/);
    expect(reply.isError).toBeFalsy();
    expect(api[remove]).not.toHaveBeenCalled();
  });

  it('answers a deletion as an ordinary result', async () => {
    const reply = await handlerOf(register)({ ...args, confirm: true, ...(name ? { confirm_name: name } : {}) });

    expect(reply.isError).toBeFalsy();
    expect(api[remove]).toHaveBeenCalledTimes(1);
  });

  it('answers a target that does not exist as an error, confirmed or not', async () => {
    vi.mocked(api.runQuery).mockResolvedValue({ data: [] } as never);
    for (const confirm of [undefined, true]) {
      const reply = await handlerOf(register)({ ...missing, confirm });
      expect(reply.isError).toBe(true);
    }
    expect(api[remove]).not.toHaveBeenCalled();
  });

  it.runIf(name)('previews again, not as an error, when confirm comes without the name', async () => {
    const reply = await handlerOf(register)({ ...args, confirm: true });

    expect(reply.isError).toBeFalsy();
    expect(reply.content[0].text).toContain(`confirm_name: "${name}"`);
    expect(api[remove]).not.toHaveBeenCalled();
  });

  it.runIf(name)('refuses a name that does not match, as an error', async () => {
    const reply = await handlerOf(register)({ ...args, confirm: true, confirm_name: 'Other' });

    expect(reply.isError).toBe(true);
    expect(reply.content[0].text).toMatch(/does not match/);
    expect(api[remove]).not.toHaveBeenCalled();
  });
});

describe('delete_rule: a rule Actual will not delete', () => {
  it('is an error', async () => {
    vi.mocked(api.getRules).mockResolvedValue([
      { id: 'r1', stage: null, conditionsOp: 'and', conditions: [], actions: [] },
    ] as never);
    vi.mocked(api.deleteRule).mockResolvedValue(false as never);

    const reply = await handlerOf(registerDeleteRule)({ rule_id: 'r1', confirm: true });

    expect(reply.content[0].text).toMatch(/could not be deleted/);
    expect(reply.isError).toBe(true);
  });
});
