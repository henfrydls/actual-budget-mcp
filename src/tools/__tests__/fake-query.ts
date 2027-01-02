/**
 * A query builder that records what was asked.
 *
 * The mocks used to be `q: () => ({ filter: () => ({ select: () => ({}) }) })`,
 * which ignores its arguments and does not model the chain. No test could
 * assert anything about the query, and one of them encoded a false belief about
 * it: the split probe was mocked to return the parent while the real engine
 * returned nothing, because the default `splits: 'inline'` adds
 * `WHERE is_parent = 0`. A green test described the opposite of production.
 *
 * This records instead, so the shape of the query is testable.
 */
export interface RecordedQuery {
  table?: string;
  filter?: Record<string, unknown>;
  options?: Record<string, unknown>;
  select?: string[];
  orderBy?: unknown;
}

export const lastQuery: RecordedQuery = {};

export function fakeQ(table: string) {
  lastQuery.table = table;
  lastQuery.filter = undefined;
  lastQuery.options = undefined;
  lastQuery.select = undefined;
  lastQuery.orderBy = undefined;

  const builder: Record<string, (arg?: unknown) => unknown> = {
    filter: (f?: unknown) => {
      lastQuery.filter = f as Record<string, unknown>;
      return builder;
    },
    options: (o?: unknown) => {
      lastQuery.options = o as Record<string, unknown>;
      return builder;
    },
    select: (s?: unknown) => {
      lastQuery.select = s as string[];
      return builder;
    },
    orderBy: (o?: unknown) => {
      lastQuery.orderBy = o;
      return builder;
    },
    limit: () => builder,
  };
  return builder;
}

/**
 * Answer a query by what it asked for.
 *
 * `create_transaction` now runs two different queries: the duplicate check
 * before writing (by account, date and amount) and the marker lookup after a
 * failure (by id). A single `runQuery` mock cannot serve both — it would hand
 * the marker's row to the duplicate check and make every test look like a
 * duplicate — and telling them apart is exactly what recording the query is
 * for.
 */
export function answerByFilter(answers: {
  byId?: unknown;
  byAccountDateAmount?: unknown;
  /** The rows-dated-after-today lookup (#100), which filters `date: { $gt }`. */
  byFutureDate?: unknown;
  /**
   * The uncleared rows the balance leaves out (#108), which filter
   * `date: { $lte }` and `cleared: false`.
   *
   * Its own branch because both lookups pass an operator object for the date,
   * so without this one the balance breakdown was handed the future-dated
   * fixture and counted those rows as uncleared, which is the kind of
   * stand-in that makes a test pass through a path it never exercised.
   */
  byUncleared?: unknown;
  fallback?: unknown;
}) {
  return async () => {
    const filter = lastQuery.filter ?? {};
    if ('id' in filter) return answers.byId ?? { data: [] };
    // Before the plain account branch, and told apart by the shape of `date`
    // rather than by the presence of `account`, which both carry: the
    // duplicate check passes a `YYYY-MM-DD` string, this one an operator
    // object. Falling through to the other branch handed reconcile's future
    // lookup the duplicate fixture and made every account look as though it
    // held transactions dated ahead.
    if (typeof filter.date === 'object' && filter.date !== null) {
      const date = filter.date as Record<string, unknown>;
      if ('$gt' in date) return answers.byFutureDate ?? { data: [] };
      if (filter.cleared === false) return answers.byUncleared ?? { data: [] };
      return answers.fallback ?? { data: [] };
    }
    if ('account' in filter) return answers.byAccountDateAmount ?? { data: [] };
    return answers.fallback ?? { data: [] };
  };
}
