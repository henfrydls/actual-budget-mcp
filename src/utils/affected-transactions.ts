import * as api from '@actual-app/api';
import { transactionsQuery } from './transaction-query.js';

/**
 * How many transactions a delete touches, for its preview.
 *
 * `api.getTransactions` nests the parts of a split inside their parent, so a
 * count over its rows never saw them: a category used on 40 parts was previewed
 * as 0 transactions and confirmed on that. A query for `all` has the parts, and
 * the closed accounts as well.
 */

/** The rows with this category. On a split only the parts have one. */
export async function countWithCategory(
  category: string,
): Promise<{ total: number; parts: number }> {
  const { data } = (await api.runQuery(
    transactionsQuery('all').filter({ category }).select(['id', 'is_child']) as never,
  )) as { data: Array<{ is_child: boolean }> };
  return { total: data.length, parts: data.filter((row) => row.is_child).length };
}

/** How many transactions have this payee. A split counts once, with its parts. */
export async function countWithPayee(payee: string): Promise<number> {
  const { data } = (await api.runQuery(
    transactionsQuery('all').filter({ payee }).select(['id', 'parent_id']) as never,
  )) as { data: Array<{ id: string; parent_id: string | null }> };
  return new Set(data.map((row) => row.parent_id ?? row.id)).size;
}
