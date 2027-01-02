import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { amountToCents, formatMoney } from '../../utils/money.js';
import { resolveDate } from '../../utils/dates.js';
import { defaultStart, requireLimit, requireOrder } from '../../utils/date-range.js';
import { resolveAccountId } from '../../utils/resolvers.js';
import { sectionHeader, formatTable } from '../../utils/formatters.js';
import { describeError } from '../../utils/errors.js';

export interface GetTransactionsInput {
  account?: string;
  start_date?: string;
  end_date?: string;
  category?: string;
  payee?: string;
  min_amount?: number;
  max_amount?: number;
  uncategorized?: boolean;
  notes_contains?: string;
  limit?: number;
}

/**
 * Build the human-readable transactions report. Returns the formatted text.
 */
export async function getTransactionsReport(input: GetTransactionsInput): Promise<string> {
  const {
    account,
    start_date,
    end_date,
    category,
    payee,
    min_amount,
    max_amount,
    uncategorized,
    notes_contains,
    limit = 50,
  } = input;

  requireLimit(limit);
  await ensureConnection();

  // "What still needs a category?" carries no date, and a month-wide default
  // answers it with "nothing" while transactions from March sit unsorted. With
  // the flag on and no dates given, look at everything and let `limit` bound
  // the answer; the report states the window it used.
  // Both ends, or the promise is false. Moving only the start said "searches
  // all dates" in three places while still stopping at today, and a
  // future-dated transaction — a scheduled one that has landed, a card charge
  // past the statement date — stayed invisible. Worse than before the change,
  // because the header now reads `1900-01-01 to ...` and looks exhaustive.
  // Searching for a tag carries no date, exactly as "what still needs a
  // category?" does not: looking for #Reimbursable to chase a reimbursement is not
  // a question about this month. Answering it with the month's rows returns
  // "nothing" and reads as "no reimbursements pending", which is the most
  // likely way to be misled by this tool.
  // Computed once and used by both the window and the filter. They used to
  // ask different questions of the same input — the window opened on
  // `notes_contains !== undefined` while the filter acted on a non-blank
  // value — so an empty string, which MCP clients send for optional strings
  // often enough, opened the whole history and then filtered nothing.
  const needle = (notes_contains ?? '').trim().toLowerCase();
  const wholeHistory = uncategorized || needle !== '';
  const endDate = wholeHistory && !end_date ? '2099-12-31' : resolveDate(end_date);
  const startDate = start_date
    ? resolveDate(start_date)
    : wholeHistory
      ? '1900-01-01'
      : defaultStart(endDate);
  requireOrder(startDate, endDate);

  // Get accounts to query
  const allAccounts = await api.getAccounts();
  let accountIds: string[];

  if (account) {
    const id = await resolveAccountId(account);
    const named = allAccounts.find((a) => a.id === id);
    if (uncategorized && named?.offbudget) {
      // The engine forces `category = null` on every transaction of an
      // off-budget account, so all of them look unsorted and none of them can
      // ever be sorted: recategorising one succeeds and changes nothing.
      // Listing them would hand over work that cannot be finished.
      return (
        `"${named.name}" is an off-budget account, so its transactions do not take ` +
        'categories: Actual clears them. There is nothing here to categorise.'
      );
    }
    accountIds = [id];
  } else if (uncategorized) {
    // Off-budget accounts are left out unless one was asked for by name. Their
    // transactions have no category because none is wanted, so counting them as
    // work to do would bury the rows that really are waiting to be sorted.
    accountIds = allAccounts.filter((a) => !a.closed && !a.offbudget).map((a) => a.id);
  } else {
    accountIds = allAccounts.filter((a) => !a.closed).map((a) => a.id);
  }

  // Build maps for names
  const accountMap = new Map(allAccounts.map((a) => [a.id, a.name]));
  const categories = await api.getCategories();
  const categoryMap = new Map(
    categories.filter((c) => 'group_id' in c).map((c) => [c.id, c.name]),
  );
  const payees = await api.getPayees();
  const payeeMap = new Map(payees.map((p) => [p.id, p.name]));

  // Fetch transactions from all relevant accounts
  let allTransactions: Array<{
    id: string;
    date: string;
    payee?: string | null;
    category?: string | null;
    amount: number;
    notes?: string | null;
    account: string;
    cleared?: boolean;
    is_parent?: boolean;
    parent_id?: string | null;
    subtransactions?: any[];
    transfer_id?: string | null;
    /** The note on the split this row is part of. Searched, so data only. */
    splitOf?: string | null;
    /** The payee as the bank or the import sent it, before any rule or rename. */
    imported_payee?: string | null;
    /** Whether this row is part of a split, which the display marks. */
    isSplitPart?: boolean;
  }> = [];

  for (const accId of accountIds) {
    const txns = await api.getTransactions(accId, startDate, endDate);

    for (const t of txns) {
      if ((t as any).is_parent && (t as any).subtransactions?.length > 0) {
        // Expand split transactions: show each sub-transaction with parent's date/payee
        for (const sub of (t as any).subtransactions) {
          allTransactions.push({
            ...sub,
            // The child's own id, not a composite. A composite reads well and
            // is useless: passing it to recategorize_transaction succeeds,
            // changes nothing, and reports success. A listed task that cannot
            // be completed is worse than one never listed.
            id: sub.id,
            date: t.date,
            payee: sub.payee || t.payee,
            // The bank sent one text for the whole purchase, and it is stored
            // on the parent only.
            imported_payee: sub.imported_payee || (t as any).imported_payee,
            // Cleared status is a property of the parent (bank-facing) transaction
            cleared: (t as any).cleared,
            notes: sub.notes || '',
            // The parent's note, which used to be dropped here and could not be
            // read back through any tool: written and unreadable. On a real
            // budget 12 of 15 splits carry one, and they hold the meaning —
            // what the purchase was, who is being reimbursed. It goes in a
            // column of its own rather than inside this note, so each part
            // still reads as one line about one thing.
            // The parent's note, or nothing. The marker shown when there is
            // none is added at render time, not here: putting it in this field
            // made it searchable, so `notes_contains: 'split'` returned parts
            // whose notes contain no such word. Presentation text must not sit
            // in a field the search reads.
            // Trimmed before the fallback: Actual stores a whitespace-only
            // note as it was given, and a truthy blank would print an empty
            // cell with no marker — the exact case the marker exists for.
            splitOf: ((t as any).notes ?? '').trim() || null,
            isSplitPart: true,
          });
        }
      } else if (!(t as any).is_child) {
        // Regular transaction (not a child of a split)
        allTransactions.push(t);
      }
    }
  }

  // Newest first, except when listing what still needs a category: there the
  // oldest are the ones most likely to be forgotten, and with `limit` at 50 a
  // backlog would push them past the end of the answer. The tool that exists to
  // surface what was overlooked should not start by hiding it.
  allTransactions.sort((a, b) =>
    uncategorized ? a.date.localeCompare(b.date) : b.date.localeCompare(a.date),
  );

  // Apply filters
  if (uncategorized) {
    // A transfer only loses its category when both sides sit on the same side
    // of the budget. Actual's rule, in `clearCategory`, is
    // `if (fromOffBudget === toOffBudget) { category: null }`, so a transfer
    // from a budgeted account to an off-budget one *keeps* its category and an
    // empty one there is a real gap.
    //
    // Treating every transfer as categoryless was wrong in the direction that
    // hides work: a monthly contribution from a budgeted account to an
    // off-budget investment account has exactly this shape, and a month where
    // it lost its category would have been reported as "nothing pending".
    const offBudgetById = new Map(allAccounts.map((a) => [a.id, Boolean(a.offbudget)]));
    const transferTargetByPayee = new Map(
      payees
        .filter((p) => (p as { transfer_acct?: string | null }).transfer_acct)
        .map((p) => [p.id, (p as { transfer_acct?: string | null }).transfer_acct as string]),
    );

    const isCategorylessTransfer = (t: {
      transfer_id?: string | null;
      payee?: string | null;
      account: string;
    }) => {
      if (!t.transfer_id) return false;
      const target = t.payee ? transferTargetByPayee.get(t.payee) : undefined;
      // Without the counterpart the engine's rule cannot be applied. Keeping
      // the row is the safe direction: one shown that needed nothing is
      // dismissed in a second; one hidden that needed sorting is never seen.
      if (!target) return false;
      return offBudgetById.get(target) === offBudgetById.get(t.account);
    };

    // What counts as "no category" was measured against the real engine rather
    // than assumed, because four different kinds of row report a null one:
    //
    //   - a plain transaction nobody has sorted yet  -> wanted
    //   - a split child with no category of its own  -> wanted
    //   - the parent of a split                      -> not wanted, its
    //     categories live on its parts, and the loop above has already
    //     replaced it with them
    //   - a transfer between two accounts on the same side of the budget
    //     -> not wanted; Actual clears the category on those. A transfer that
    //     crosses the budget boundary keeps its category, so an empty one
    //     there is a real gap and is listed
    //
    // Without the last two this would answer a question about tidying up with
    // a list of rows that are already exactly as they should be.
    allTransactions = allTransactions.filter(
      (t) => !t.category && !t.is_parent && !isCategorylessTransfer(t),
    );
  }

  // An id or a name, like every other tool that takes a category.
  //
  // It compared the row's resolved *name* with the argument, so an id never
  // matched and the reply was an empty list, which reads as "this category has
  // nothing" (#136). That is the one tool where the same argument quietly
  // meant something else, and the documentation recommends ids exactly where
  // names collide, so it steered people onto the path that failed.
  //
  // Names keep matching on a substring, which is what they have always done
  // and what makes `category: "Mark"` find "Market". An id is matched
  // whole: a partial id is not a search, it is a typo.
  let categoryNotFound: string | undefined;
  // Trimmed once, and the same value decides whether there is a filter and
  // what it filters on. Asking two different questions of one input is the
  // mistake #96 cost a round over, and it came straight back here: `if
  // (category)` was true for " " while the filter trimmed it to "", and
  // `''.includes('')` is true for every row — so a blank argument showed
  // everything in the window, uncategorised rows included, while reading as
  // though it had filtered. Blank means no filter, like `notes_contains`.
  const wanted = (category ?? '').trim();
  if (wanted !== '') {
    // Matched without case, because an id copied out of a reply carries a
    // capital often enough, and " 6A1C…" is the same id. Getting that wrong
    // produced "No category matches" followed by "an id works here too",
    // about an id that was complete.
    const trimmed = wanted;
    const byId = [...categoryMap.keys()].find(
      (id) => id.toLowerCase() === trimmed.toLowerCase(),
    );
    if (byId) {
      allTransactions = allTransactions.filter((t) => t.category === byId);
    } else {
      const lower = trimmed.toLowerCase();
      const matches = [...categoryMap.values()].some((name) =>
        name.toLowerCase().includes(lower),
      );
      // Nothing by that name and nothing by that id. Saying so beats an empty
      // list: one is a question answered, the other is a wrong answer.
      if (!matches) categoryNotFound = trimmed;
      allTransactions = allTransactions.filter((t) => {
        const catName = t.category ? categoryMap.get(t.category) : '';
        return catName?.toLowerCase().includes(lower);
      });
    }
  }

  if (needle !== '') {
    // Both the row's own note and the note of the split it belongs to, because
    // both are shown. What is searched and what is displayed must be the same
    // string: a row matching on text the reader cannot see looks like a broken
    // search, and here it was one — a note on a split parent could not be read
    // back at all.
    //
    // `toLowerCase` on both sides and nothing else. Folding accents on the
    // search side only would match "cafe" against a displayed "café" and leave
    // no way to see why.
    allTransactions = allTransactions.filter((t) => {
      const own = (t.notes || '').toLowerCase();
      const parent = (t.splitOf || '').toLowerCase();
      return own.includes(needle) || parent.includes(needle);
    });
  }

  if (payee) {
    const lower = payee.toLowerCase();
    allTransactions = allTransactions.filter((t) => {
      const payeeName = t.payee ? payeeMap.get(t.payee) : '';
      return payeeName?.toLowerCase().includes(lower);
    });
  }

  // Through the same conversion as every other amount, rather than a hundred
  // written here, so the bound and the rows are at the same scale whatever
  // the currency (#141; see money.ts).
  if (min_amount !== undefined) {
    const minCents = amountToCents(min_amount);
    allTransactions = allTransactions.filter((t) => t.amount >= minCents);
  }

  if (max_amount !== undefined) {
    const maxCents = amountToCents(max_amount);
    allTransactions = allTransactions.filter((t) => t.amount <= maxCents);
  }

  // Apply limit
  const limited = allTransactions.slice(0, limit);

  if (limited.length === 0) {
    if (categoryNotFound !== undefined) {
      return (
        `No category matches "${categoryNotFound}", by name or by id, so nothing could match the ` +
        'filter. Check the spelling against get_categories. An id works here too, and is ' +
        'matched whole rather than as a fragment.' +
        // Two words that sound like a category and are not one: the engine has
        // no "Uncategorized", it has rows whose category is null, and this
        // tool reaches them through a different argument.
        (/^(uncategori[sz]ed|sin categor[ií]a)$/i.test(categoryNotFound)
          ? ' For transactions that have no category, pass uncategorized: true instead.'
          : '')
      );
    }
    return `No transactions found for the specified filters (${startDate} to ${endDate}).`;
  }

  const lines: string[] = [
    sectionHeader(`Transactions: ${startDate} to ${endDate}`),
    `Showing ${limited.length} of ${allTransactions.length} transactions`,
    '',
  ];

  // Cleared is appended after the existing columns to preserve backward compatibility.
  // "Split of" is appended after the existing columns, as Cleared was before
  // it, so nothing reading this table by position moves. It is empty on
  // ordinary rows, so it costs nothing outside splits. `imported_payee` goes
  // last for the same reason (#302).
  //
  // Two headers are written the way another tool spells the field, because
  // that is where the value goes next. A column called "ID" was sent back as
  // `id`, which the tools that take a `transaction_id` refuse (#307), and
  // `imported_payee` is the field a rule condition names.
  const headers = [
    'transaction_id',
    'Date',
    'Payee',
    'Category',
    'Amount',
    'Account',
    'Notes',
    'Cleared',
    'Split of',
    'imported_payee',
  ];
  const rows = limited.map((t) => [
    t.id,
    t.date,
    t.payee ? payeeMap.get(t.payee) || '' : '',
    t.category ? categoryMap.get(t.category) || '' : '',
    formatMoney(t.amount),
    accountMap.get(t.account) || '',
    t.notes || '',
    t.cleared ? '✓' : '✗',
    // Resolved here so the marker is never searchable.
    t.splitOf || (t.isSplitPart ? '(part of a split)' : ''),
    t.imported_payee || '',
  ]);

  lines.push(
    formatTable(headers, rows, [
      'left',
      'left',
      'left',
      'left',
      'right',
      'left',
      'left',
      'left',
      'left',
      'left',
    ]),
  );

  // Total
  const sum = (rows: Array<{ amount: number }>) =>
    formatMoney(rows.reduce((total, t) => total + t.amount, 0));
  lines.push('');
  lines.push(
    limited.length === allTransactions.length
      ? `Total: ${sum(allTransactions)}`
      : `Total of all ${allTransactions.length}: ${sum(allTransactions)} (the ${limited.length} shown: ${sum(limited)})`,
  );

  return lines.join('\n');
}

export function registerGetTransactions(server: Registrar): void {
  server.tool(
    'get_transactions',
    'List transactions with optional filters. Returns transaction_id, date, payee, category, amount, ' +
      'account, notes, cleared status, the note on the split a part belongs to, and imported_payee: ' +
      'the payee text the bank or the import sent, which is what a rule on imported_payee matches.',
    {
      account: z
        .string()
        .optional()
        .describe('Account name or ID to filter by'),
      start_date: z
        .string()
        .optional()
        .describe(
          'Start date (YYYY-MM-DD or natural language like "start of month", "30 days ago"). Defaults to the 1st of this month, or of end_date\'s month if earlier, or to every date when uncategorized or notes_contains is set.',
        ),
      end_date: z
        .string()
        .optional()
        .describe('End date (YYYY-MM-DD or natural language). Defaults to today, or to every date when uncategorized or notes_contains is set.'),
      category: z
        .string()
        .optional()
        .describe(
          'Category to filter by: a name, matched on any part of it, or a full category ID. ' +
          'For transactions with no category at all, use uncategorized instead.',
        ),
      payee: z
        .string()
        .optional()
        .describe('Payee name to filter by (partial match)'),
      min_amount: z
        .number()
        .optional()
        .describe('Lowest amount, signed (expenses are negative)'),
      max_amount: z
        .number()
        .optional()
        .describe('Highest amount, signed: -500 for expenses of at least 500'),
      uncategorized: z
        .boolean()
        .optional()
        .describe(
          'Only transactions with no category. Left out: split parents (their categories live on their parts), transfers between accounts on the same side of the budget (Actual clears those), and off-budget accounts (they take no categories at all). Searches all dates unless you give a range.',
        ),
      notes_contains: z
        .string()
        .optional()
        .describe(
          'Only transactions whose notes contain this text, case-insensitive. Also matches the note on the split a transaction belongs to, shown in the "Split of" column. Searches every date unless you give a range, since a tag is not a question about this month.',
        ),
      limit: z
        .number()
        .optional()
        .default(50)
        .describe('Maximum number of transactions to return (default 50)'),
    },
    { title: 'List transactions', readOnlyHint: true },
    async (input) => {
      try {
        const text = await getTransactionsReport(input);
        return { content: [{ type: 'text', text }] };
      } catch (error) {
        const message = describeError(error);
        return {
          content: [{ type: 'text', text: `Error: ${message}` }],
          isError: true,
        };
      }
    },
  );
}
