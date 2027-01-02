import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fakeQ } from './fake-query.js';

vi.mock('@actual-app/api', () => ({
  default: {},
  getCategories: vi.fn(),
  runQuery: vi.fn(),
  q: (table: string) => fakeQ(table),
  deleteCategory: vi.fn(),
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
import { resetPreviews } from '../../utils/preview-memory.js';
import { deleteCategoryGuarded } from '../write/delete-category.js';

describe('deleteCategoryGuarded (destructive: budget and rollover are lost)', () => {
  beforeEach(() => {
    resetPreviews();
    vi.mocked(api.getCategories).mockReset().mockResolvedValue([
      { id: 'c1', name: 'Groceries', group_id: 'g1', hidden: false },
      { id: 'c2', name: 'Food', group_id: 'g1', hidden: false },
    ] as never);
    vi.mocked(api.runQuery).mockReset().mockResolvedValue({
      data: [
        { id: 't1', is_child: false },
        { id: 't2', is_child: false },
      ],
    } as never);
    vi.mocked(api.deleteCategory).mockReset().mockResolvedValue(undefined as never);
  });

  it('previews on the first call and deletes nothing', async () => {
    const result = await deleteCategoryGuarded({ category: 'Groceries' });

    expect(result.deleted).toBe(false);
    expect(api.deleteCategory).not.toHaveBeenCalled();
  });

  it('warns that budget and rollover history go with it', async () => {
    const result = await deleteCategoryGuarded({ category: 'Groceries' });

    expect(result.lines.join('\n')).toMatch(/budget/i);
    expect(result.lines.join('\n')).toMatch(/rollover/i);
  });

  it('points at transfer_to as the non-destructive path', async () => {
    const result = await deleteCategoryGuarded({ category: 'Groceries' });

    expect(result.lines.join('\n')).toContain('transfer_to');
  });

  it('deletes once confirmed with the exact name', async () => {
    const result = await deleteCategoryGuarded({
      category: 'Groceries',
      confirm: true,
      confirm_name: 'Groceries',
    });

    expect(result.deleted).toBe(true);
    expect(api.deleteCategory).toHaveBeenCalledWith('c1', undefined);
  });

  it('shows it again when the confirmation moves them elsewhere, and says that is why', async () => {
    const yes = { category: 'Groceries', confirm: true, confirm_name: 'Groceries' };
    await deleteCategoryGuarded({ category: 'Groceries' });

    const second = await deleteCategoryGuarded({ ...yes, transfer_to: 'Food' });

    expect(second.deleted).toBe(false);
    expect(second.lines[0]).toContain('This is not what was last shown');
    expect(second.lines.join('\n')).not.toContain('The budget changed');
    expect(second.lines.join('\n')).toContain('moved to Food');
    expect((await deleteCategoryGuarded({ ...yes, transfer_to: 'Food' })).deleted).toBe(true);
  });

  it('says the budget changed when the count did', async () => {
    await deleteCategoryGuarded({ category: 'Groceries' });
    vi.mocked(api.runQuery).mockResolvedValue({ data: [] } as never);

    const second = await deleteCategoryGuarded({
      category: 'Groceries',
      confirm: true,
      confirm_name: 'Groceries',
    });

    expect(second.deleted).toBe(false);
    expect(second.lines[0]).toContain('The budget changed');
  });

  it('refuses a mismatched name and deletes nothing', async () => {
    await expect(
      deleteCategoryGuarded({ category: 'Groceries', confirm: true, confirm_name: 'Grocerys' }),
    ).rejects.toThrow(/does not match/i);
    expect(api.deleteCategory).not.toHaveBeenCalled();
  });
});
