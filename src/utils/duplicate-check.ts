import * as api from '@actual-app/api';
import { transactionsQuery, dateBetween } from './transaction-query.js';
import { formatMoney } from './money.js';
import { currentSyncScope, syncNow, type SyncOutcome } from './sync-clock.js';
import { withoutCredentials } from './redact.js';

/**
 * Look for a transaction that already says what this one is about to say.
 *
 * Two agents working against one budget is the normal case here, and neither
 * can see what the other just wrote. Recording the same payment twice was
 * reported with no way to tell it had happened except syncing and reading by
 * hand (#88). It pairs with #79: an error that lies about whether a write
 * landed, and no duplicate detection, is the combination that quietly corrupts
 * a budget.
 *
 * Same account, same date, same amount. Deliberately not the payee or the
 * notes: a rule can rewrite both between asking and landing, and two entries of
 * one payment often differ in exactly those fields — one typed by hand, one
 * imported. Matching on them would miss the case this exists for.
 *
 * ## What it cannot catch
 *
 * The same argument that rules out payee and notes applies, in a weaker form,
 * to the three fields it does use. The lookup asks with the values the caller
 * gave; a rule that rewrites the amount or the date rewrites them *after* the
 * row is stored, so the stored row no longer matches what was asked and the
 * duplicate goes through. There is no way around it from this side — the values
 * after the rule are not knowable until something has been written — so it is
 * written down rather than papered over. Renaming rules, which are the common
 * kind, are unaffected.
 */
export interface ExistingTransaction {
  id: string;
  date: string;
  amount: number;
  payeeName?: string;
  /**
   * The payee's id, for callers that need to know *which* payee rather than
   * what it is called.
   *
   * Two accounts can share a name -- Actual allows it -- and a transfer payee
   * is named after its account, so comparing names called a transfer to one
   * "Ahorro" a duplicate of a transfer to the other. The id is the identity;
   * the name is for the reader.
   */
  payeeId?: string;
  notes?: string | null;
  /** One leg of a transfer, which reads as ordinary income or spending unless said. */
  isTransfer: boolean;
}

/**
 * Pull what other processes have written, then read.
 *
 * A tool called through the server has pulled by now, in `fresh-writes.ts`, and
 * this only says how that went. It pulls for a caller that came another way.
 * Either way a pull before the read is the difference between a check
 * that works and one that only looks like it does: #88 is about two agents
 * against one budget, and neither sees the other's rows until it syncs. Without
 * this the lookup would interrogate a local copy that, by construction, cannot
 * hold the row it is looking for — the motivating case would be the one case it
 * could never catch.
 *
 * **It has to be awaited.** Starting the pull and reading anyway leaves exactly
 * the behaviour this replaced, while looking like the fix: a test that only
 * checks which call was made first cannot tell the two apart, so the one here
 * checks that the pull has *finished*.
 *
 * A sync that fails must not stop anyone recording a transaction, so it is
 * reported on stderr and the read happens regardless. The result is weaker, not
 * wrong: it still sees everything this process wrote. The caller is not left
 * guessing either, because a write's own sync is still to come and reports its
 * own failure.
 *
 * The prefix names the package rather than a tool: this is shared, and #98 will
 * give it more callers than `create_transaction`.
 */
export async function pullBeforeReading(what: string): Promise<void> {
  // The call already did, before it started. See `fresh-writes.ts`.
  const pulled = currentSyncScope()?.pulled;
  if (pulled) return warnIfStale(what, pulled);
  // `syncNow` answers rather than throwing (#162), so this reads the answer.
  // What it does with it has not changed: warn and carry on. The check this
  // guards still sees everything this process wrote, and the write's own
  // sync is still to come and says for itself whether it reached the server.
  //
  // `pulling` is what keeps this out of that answer. Measured: a duplicate
  // refused by the check that follows came back saying the write "did not
  // reach the Actual server" and not to repeat the call, when there had been
  // no write at all.
  warnIfStale(what, await syncNow({ pulling: true }));
}

function warnIfStale(what: string, outcome: SyncOutcome): void {
  if (outcome.ok) return;
  // stderr: stdout carries JSON-RPC.
  console.error(
    `[actual-budget-mcp] warning: could not sync before ${what}, so it saw only ` +
      "this machine's copy of the budget and may have missed what another client " +
      'wrote. Reason: ' +
      withoutCredentials(String((outcome.error as Error)?.message ?? outcome.error)),
  );
}

export async function findPossibleDuplicates(
  accountId: string,
  date: string,
  amountCents: number,
  // A batch checks one row after another and the pull is a full network round
  // trip, so doing it per row costs rows x the timeout against a server that
  // has stopped answering: measured, ten rows held the write queue for twelve
  // seconds with a one-second deadline, and would hold it twelve minutes with
  // the default. Nothing another client writes in between would be seen
  // anyway, because the rows are checked in one pass. The default is
  // unchanged, so a single-row caller still pulls.
  options: {
    alreadyPulled?: boolean;
    /**
     * How many days either side of `date` to look, for a caller comparing
     * against something a different bank posted (#161). Zero, the default,
     * is the exact date and is what a duplicate of a row means.
     */
    withinDays?: number;
  } = {},
): Promise<ExistingTransaction[]> {
  if (!options.alreadyPulled) {
    await pullBeforeReading('checking whether this transaction already exists');
  }

  const within = options.withinDays ?? 0;
  // `dateBetween` rather than a range written here. The obvious form drops
  // one of its bounds without saying so, and the note beside the helper has
  // the measurement; writing it twice is how the same mistake reached
  // `reconcile_account` and went unnoticed for four releases (#179).
  const dateFilter =
    within === 0 ? { date } : dateBetween(shiftDate(date, -within), shiftDate(date, within));

  const result = await api.runQuery(
    transactionsQuery('all')
      // `splits: 'all'` and not the default. AQL's default adds
      // `WHERE is_parent = 0`, so a duplicated split parent would be invisible
      // here, which is the failure #91 spent four rounds on.
      //
      // `all` also returns the children, and they must be excluded. A child is
      // not a transaction anyone can record twice: it is an internal share of
      // its parent, it inherits the parent's payee, and it carries no mark of
      // being part of anything. Reporting one rejects a legitimate purchase and
      // names a row the user cannot find — a -40 chemist's bill refused for
      // matching the -40 share of a -70 supermarket split, under the name
      // "Super". The parent is still matched, at the full amount, which is the
      // row a duplicate would actually collide with.
      .filter({ account: accountId, ...dateFilter, amount: amountCents, is_child: false })
      .select(['id', 'date', 'amount', 'notes', 'payee', 'transfer_id']),
  );
  const rows = (result as { data?: Array<Record<string, unknown>> } | undefined)?.data;
  if (!Array.isArray(rows) || rows.length === 0) return [];

  // Payee ids mean nothing to a reader, and the whole point is to name the
  // transaction well enough to recognise it.
  const payees = await api.getPayees();
  const names = new Map(payees.map((p) => [p.id, p.name]));

  return rows.map((row) => ({
    id: String(row.id),
    date: String(row.date),
    amount: Number(row.amount),
    payeeName: row.payee ? names.get(String(row.payee)) : undefined,
    payeeId: row.payee ? String(row.payee) : undefined,
    notes: (row.notes as string | null) ?? null,
    isTransfer: row.transfer_id != null,
  }));
}

/**
 * A row already sitting where the counterpart is about to land.
 *
 * A transfer writes two rows, and only the one in the account being written to
 * goes through the duplicate check: the other appears in the target account
 * with nothing having looked there. So a card payment already imported from
 * the bank, as an ordinary row with its `imported_id`, is joined by the
 * transfer's own leg for the same amount on the same day, and the account
 * shows the money arriving twice. For anyone importing statements from more
 * than one bank that is every month.
 *
 * Only rows that are **not** already part of a transfer count. A linked row is
 * the far leg of some other movement, which is a different thing from a loose
 * import that this one would duplicate.
 *
 * `amountCents` is the amount of the row being written, so the counterpart is
 * its negative.
 */
export async function findUnlinkedCounterpart(
  targetAccountId: string,
  date: string,
  amountCents: number,
  options: { alreadyPulled?: boolean } = {},
): Promise<ExistingTransaction[]> {
  const rows = await findPossibleDuplicates(targetAccountId, date, -amountCents, {
    ...options,
    withinDays: COUNTERPART_WINDOW_DAYS,
  });
  return rows.filter((row) => !row.isTransfer);
}

/**
 * How far apart the two sides of one movement can be dated.
 *
 * One day either side, fixed. A payment leaving a current account on the 10th
 * and arriving on the card on the 11th is the ordinary case when the two
 * statements come from different banks, and the exact date was the only thing
 * being compared.
 *
 * It is a trade, not a free improvement: two genuine movements of the same
 * size a day apart now collide, and a second card payment of the same amount
 * does happen. The way out is `allow_duplicate`, and the message says which
 * row it collided with and on what date, so the person can tell which of the
 * two cases they are in rather than being stopped without a reason.
 */
export const COUNTERPART_WINDOW_DAYS = 1;

/** A date shifted by whole days, in the same `YYYY-MM-DD` form. */
function shiftDate(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00`);
  at.setDate(at.getDate() + days);
  const month = String(at.getMonth() + 1).padStart(2, '0');
  const day = String(at.getDate()).padStart(2, '0');
  return `${at.getFullYear()}-${month}-${day}`;
}

/**
 * Say which row is already there, and that the transfer may not be needed.
 *
 * Deliberately not the same advice as a plain duplicate. Here the way out is
 * usually not `allow_duplicate` at all: the movement is already recorded, as
 * one side of it, and what is missing is the link rather than the money.
 */
function describeCounterpartClash(
  existing: ExistingTransaction[],
  targetAccountName: string,
  /**
   * The date of the row that was about to be written.
   *
   * Needed because the two sides can be a day apart, and the sentence used to
   * say "on the same day" regardless: a row from the 25th was described as
   * being on the same day as a transfer dated the 26th, which reads as though
   * the tool had found something that is not there.
   */
  newRowDate?: string,
): string[] {
  const lines = [
    existing.length === 1
      ? `${targetAccountName} already has the other side of this movement, ${NOTHING_CREATED}`
      : `${targetAccountName} already has ${existing.length} rows that could be the other ` +
        `side of this movement, ${NOTHING_CREATED}`,
    '',
  ];

  for (const t of existing) lines.push(...describeExisting(t, targetAccountName));

  // From the dates themselves. Same day, a day either side, or a mix of the
  // two when more than one row matched.
  const dates = [...new Set(existing.map((t) => t.date))];
  const sameDay = newRowDate !== undefined && dates.every((d) => d === newRowDate);
  const many = existing.length > 1;

  lines.push('', `A transfer would create a second row in ${targetAccountName}.`);
  if (newRowDate === undefined) {
    lines.push('It is for the same amount.');
  } else if (sameDay) {
    lines.push(`It is for the same amount, on the same day: ${newRowDate}.`);
  } else {
    // The dates laid out rather than summarised. Saying "a day apart" was
    // false as soon as two rows matched and one of them was on the same day,
    // and which of them it is cannot be read off a single sentence anyway.
    lines.push(
      'It is for the same amount, on these dates:',
      `  already there: ${dates.join(', ')}`,
      `  this row:      ${newRowDate}`,
    );
  }
  lines.push(
    many
      ? 'If the rows above are this same payment, already imported from the bank, you do not'
      : 'If the row above is this same payment, already imported from the bank, you do not',
    'need the transfer. If it is a different movement that happens to match, call again with',
    'allow_duplicate: true.',
  );
  return lines;
}

/**
 * Say that the account the money leaves already has this payment.
 *
 * The way out is to turn that row into the transfer, which keeps what the bank
 * brought with it. `transferPayeeId` is the payee that stands for the other
 * account.
 */
function describeSourceClash(
  existing: ExistingTransaction[],
  accountName: string,
  transferPayeeId: string,
): string[] {
  const one = existing.length === 1;
  // Measured: setting the payee a row already has changes nothing, so Actual
  // does not add the other side.
  const named = existing.filter((t) => t.payeeId === transferPayeeId).length;
  const same = `If ${one ? 'it is' : 'one of them is'} this same payment, `;
  const makeIt = `call update_transaction with its id and payee: "${transferPayeeId}".`;
  const remove = 'delete it with delete_transaction and call this again.';
  const advice =
    named === 0
      ? `${same}make it the transfer: ${makeIt}`
      : named === existing.length
        ? `${same}${remove}`
        : `${same}make it the transfer: ${makeIt} If it already has that payee, ${remove}`;
  return describePossibleDuplicates(existing, accountName, [
    `${one ? 'It is' : 'They are'} not part of a transfer, and creating one would take the same ` +
      `amount out of ${accountName} again.`,
    advice,
    'If this is a different payment, call again with allow_duplicate: true.',
  ]);
}

/** A transfer about to be written, seen from the account its first row goes in. */
export interface PlannedTransfer {
  accountId: string;
  accountName: string;
  targetId: string;
  targetName: string;
  /** The payee that stands for the target account. */
  payeeId: string;
  date: string;
  /** The amount of the row in `accountId`. */
  amountCents: number;
}

/** What is already recorded that a transfer could repeat. */
export interface TransferClash {
  /** The same transfer, whichever side it was written from. */
  same: ExistingTransaction[];
  /** Ordinary rows that could be this payment, in each account. */
  source: ExistingTransaction[];
  target: ExistingTransaction[];
}

/**
 * Everything a transfer could repeat, or null when there is nothing.
 *
 * All of it in one answer, because `allow_duplicate` skips every check: when
 * only the first finding was named, a retry of a transfer that had landed was
 * told about an unrelated coffee, and the flag it offered wrote the transfer a
 * second time. Every tool that writes a transfer asks here, so the three of
 * them find the same things.
 */
export async function findTransferClash(
  plan: PlannedTransfer,
  options: { alreadyPulled?: boolean } = {},
): Promise<TransferClash | null> {
  const { accountId, targetId, date, amountCents } = plan;
  const existing = await findPossibleDuplicates(accountId, date, amountCents, options);
  const pulled = { alreadyPulled: true };
  const clash = {
    same: existing.filter((t) => t.isTransfer && t.payeeId === plan.payeeId),
    source: await findUnlinkedCounterpart(accountId, date, -amountCents, pulled),
    target: await findUnlinkedCounterpart(targetId, date, amountCents, pulled),
  };
  return clash.same.length + clash.source.length + clash.target.length > 0 ? clash : null;
}

export function describeTransferClash(clash: TransferClash, plan: PlannedTransfer): string[] {
  const { same, source, target } = clash;
  const { accountName, targetName } = plan;
  if (source.length + target.length === 0) {
    return describePossibleDuplicates(same, accountName, [
      'Same two accounts, same date, same amount. If this is a second, genuine',
      'movement rather than the same one recorded twice, call again with',
      'allow_duplicate: true. Two identical transfers in a day are ordinary:',
      'a withdrawal split across two operations, or a card paid twice.',
    ]);
  }
  if (same.length + target.length === 0) {
    return describeSourceClash(source, accountName, plan.payeeId);
  }
  if (same.length + source.length === 0) {
    return describeCounterpartClash(target, targetName, plan.date);
  }

  const rows = (title: string, found: ExistingTransaction[], account: string) =>
    found.length === 0
      ? []
      : ['', title, ...found.flatMap((t) => describeExisting(t, account))];
  return [
    same.length > 0
      ? `This transfer already exists, ${NOTHING_CREATED}`
      : `Both accounts already have a row that could be this payment, ${NOTHING_CREATED}`,
    ...rows('The same transfer, on the same date for the same amount:', same, accountName),
    ...rows(`Not part of a transfer, in ${accountName}:`, source, accountName),
    ...rows(`Not part of a transfer, in ${targetName}:`, target, targetName),
    '',
    ...(same.length > 0
      ? [
          'If you are repeating a call, the transfer is in and there is nothing more to do. The',
          'other rows have the same amount and may be unrelated. Only if this is a second,',
          'genuine transfer, call again with allow_duplicate: true.',
        ]
      : [
          'If they are the two sides of this payment, both are recorded and a transfer would put',
          'it in twice. If this is a different payment, call again with allow_duplicate: true.',
        ]),
  ];
}

/** One row already in the budget, with what it takes to recognise it. */
function describeExisting(t: ExistingTransaction, accountName: string): string[] {
  const bits = [t.date, formatMoney(t.amount), accountName];
  if (t.payeeName) bits.push(t.payeeName);
  if (t.notes) bits.push(t.notes);
  // Said, not left to be inferred: the far leg of a transfer is an ordinary
  // row in this account and reads as income or spending that was already
  // recorded. Knowing it is a transfer is what tells the caller whether
  // their own entry is the duplicate or the other half of a movement.
  if (t.isTransfer) bits.push('(one leg of a transfer)');
  return [`  ${bits.join('  ')}`, `    id: ${t.id}`];
}

/**
 * Describe what was found, and how to go ahead anyway.
 *
 * A warning that only warns leaves the duplicate created, which is the harm.
 * This returns a preview instead, so the caller decides before anything is
 * written. The destructive tools answer the same way, and like theirs this is
 * not an `isError`: nothing failed.
 *
 * Two identical coffees on one card on one day are a real thing, so the way
 * through is one flag and one more call, not an argument.
 */
const NOTHING_CREATED = 'so nothing was created:';

/**
 * Did this come back instead of a transaction?
 *
 * A tool that creates *through* `create_transaction` has to know, or it
 * announces work it did not do. `reconcile_currency_residual` printed
 * "Currency residual reconciled" above this very text, with the balance
 * unchanged. The predicate sits next to the sentence it matches so the two
 * cannot drift apart.
 */
export function isDuplicatePreview(lines: string[]): boolean {
  return lines.length > 0 && lines[0].endsWith(NOTHING_CREATED);
}

export function describePossibleDuplicates(
  existing: ExistingTransaction[],
  accountName: string,
  advice: string[] = [
    'Same account, same date, same amount. If this is a second, genuine payment',
    'rather than the same one recorded twice, call again with allow_duplicate: true.',
  ],
): string[] {
  const lines = [
    existing.length === 1
      ? `A transaction like this one already exists, ${NOTHING_CREATED}`
      : `${existing.length} transactions like this one already exist, ${NOTHING_CREATED}`,
    '',
  ];

  for (const t of existing) lines.push(...describeExisting(t, accountName));

  // The way through is the caller's to choose, and it is not the same for
  // every tool that creates. `reconcile_currency_residual` computes what it
  // writes from the balance, so its safe move is to run again and let it
  // recompute, not to force the write past the check.
  lines.push('', ...advice);
  return lines;
}
