/**
 * Whether one saved rule matches a transaction (#301).
 *
 * The engine can run every rule on a transaction without saving, and offers
 * nothing to run just one. What it does offer is `make-filters-from-conditions`,
 * which turns the conditions into a query, and the two do not agree. Measured
 * over 250 conditions: as a query, `contains "%"` matches every row with text,
 * `contains "ñ"` matches a plain n, a tag matches only in its own case, and a
 * condition on payee_name throws. That was 26.12: 27.1 takes `%` as text
 * (actualbudget/actual#9926), and the rules never did otherwise. Changing the rows a query finds would change
 * rows the rule never touches on an import.
 *
 * So the comparison is made here, the way the engine's own rules make it, and
 * `rule-match.integration.test.ts` holds it to the engine one condition at a
 * time.
 */
export interface RuleCondition {
  field: string;
  op: string;
  value: unknown;
  options?: { inflow?: boolean; outflow?: boolean } | null;
}

/** The fields of a transaction that a condition is read against. */
export type MatchableRow = Record<string, unknown>;

type Test = (row: MatchableRow) => boolean;

const TEXT_FIELDS = new Set(['notes', 'imported_payee', 'payee_name']);
const ID_FIELDS = new Set(['payee', 'category', 'category_group', 'account']);

function shiftDays(date: string, days: number): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

function dateTest(op: string, value: unknown): ((date: string) => boolean) | undefined {
  // A recurrence, which is what the rule of a schedule holds, or a range.
  if (typeof value !== 'string') return undefined;
  if (op === 'is') return (date) => date.startsWith(value);
  if (value.length !== 10) return undefined;
  switch (op) {
    case 'isapprox': {
      const [low, high] = [shiftDays(value, -2), shiftDays(value, 2)];
      return (date) => date >= low && date <= high;
    }
    case 'gt':
      return (date) => date > value;
    case 'gte':
      return (date) => date >= value;
    case 'lt':
      return (date) => date < value;
    case 'lte':
      return (date) => date <= value;
  }
  return undefined;
}

function amountTest(op: string, value: unknown): ((amount: number) => boolean) | undefined {
  if (op === 'isbetween') {
    const { num1, num2 } = (value ?? {}) as { num1?: unknown; num2?: unknown };
    if (typeof num1 !== 'number' || typeof num2 !== 'number') return undefined;
    return (n) => n >= Math.min(num1, num2) && n <= Math.max(num1, num2);
  }
  if (typeof value !== 'number') return undefined;
  switch (op) {
    case 'is':
      return (n) => n === value;
    case 'isapprox': {
      const margin = Math.round(Math.abs(value) * 0.075);
      return (n) => n >= value - margin && n <= value + margin;
    }
    case 'gt':
      return (n) => n > value;
    case 'gte':
      return (n) => n >= value;
    case 'lt':
      return (n) => n < value;
    case 'lte':
      return (n) => n <= value;
  }
  return undefined;
}

/** `null` here is a field with nothing in it, which only `is` and `isNot` can match. */
function textTest(op: string, value: unknown): ((text: string | null) => boolean) | undefined {
  if (op === 'oneOf' || op === 'notOneOf') {
    if (!Array.isArray(value)) return undefined;
    return (text) => text !== null && value.includes(text) === (op === 'oneOf');
  }
  if (op === 'is') return (text) => text === value;
  if (op === 'isNot') return (text) => text !== value;
  if (typeof value !== 'string') return undefined;
  switch (op) {
    case 'contains':
      return (text) => text !== null && text.includes(value);
    case 'doesNotContain':
      return (text) => text !== null && !text.includes(value);
    case 'matches': {
      let pattern: RegExp;
      try {
        pattern = new RegExp(value);
      } catch {
        return () => false;
      }
      return (text) => text !== null && pattern.test(text);
    }
    case 'hasTags':
    case 'hasAnyTag': {
      const tags = [...value.toLowerCase().matchAll(/#*([^#\s]+)/g)].map(
        ([, tag]) =>
          new RegExp(`(?<!#)#${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([\\s#]|$)`),
      );
      return (text) =>
        text !== null &&
        (op === 'hasTags' ? tags.every((t) => t.test(text)) : tags.some((t) => t.test(text)));
    }
  }
  return undefined;
}

function conditionTest({ field, op, value, options }: RuleCondition): Test | undefined {
  if (field === 'amount') {
    const test = amountTest(op, value);
    if (!test) return undefined;
    return (row) => {
      const amount = Number(row.amount);
      if (options?.outflow) return amount <= 0 && test(-amount);
      if (options?.inflow) return amount >= 0 && test(amount);
      return test(amount);
    };
  }
  if (field === 'date') {
    const test = dateTest(op, value);
    return test && ((row) => typeof row.date === 'string' && test(row.date));
  }
  if (field === 'cleared' || field === 'reconciled') {
    return op === 'is' ? (row) => row[field] === value : undefined;
  }
  // The engine does not put these two on the transaction it hands the rules.
  if (field === 'transfer' || field === 'parent') return () => false;
  if (TEXT_FIELDS.has(field)) {
    const lower = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() : v);
    const test = textTest(op, Array.isArray(value) ? value.map(lower) : lower(value));
    return test && ((row) => test(String(row[field] ?? '').toLowerCase()));
  }
  if (ID_FIELDS.has(field)) {
    const test = textTest(op, value);
    // A row with no category has no group at all, and nothing matches that,
    // not even `isNot`.
    return test && ((row) => row[field] !== undefined && test((row[field] as string) ?? null));
  }
  return undefined;
}

/**
 * The test a rule makes, or the condition that cannot be checked here.
 *
 * A row needs `payee_name`, and `category_group` when it has a category.
 */
export function ruleTest(rule: {
  conditionsOp: string;
  conditions: RuleCondition[];
}): { test: Test } | { unknown: RuleCondition } {
  const tests: Test[] = [];
  for (const condition of rule.conditions) {
    const test = conditionTest(condition);
    if (!test) return { unknown: condition };
    tests.push(test);
  }
  // The engine never runs a rule with no conditions.
  if (tests.length === 0) return { test: () => false };
  return {
    test: (row) =>
      rule.conditionsOp === 'or' ? tests.some((t) => t(row)) : tests.every((t) => t(row)),
  };
}
