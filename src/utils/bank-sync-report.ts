import * as api from '@actual-app/api';
import { getInternal } from '../connection.js';
import { describeError } from './errors.js';
import { formatDate } from './dates.js';
import { formatMoney } from './money.js';
import { API_KEY_BANK_SYNC, usesApiKey } from './api-key.js';

/**
 * What a bank sync brought in, from what the engine says it did (#221).
 *
 * From Actual 26.11 `runBankSync` answers
 * `{ newTransactions, matchedTransactions, updatedAccounts }`, each a list of
 * ids. Before that it answered nothing at all, so the tool could only say the
 * sync had run and the caller had to go and look.
 *
 * Ids, not rows: the engine hands back what it touched and the rows have to
 * be read back to say anything about them. They are read per account, over a
 * window, because that is the only public way to ask for a transaction.
 *
 * Both shapes are handled on purpose. The library this repository pins today
 * returns `undefined`, the next one returns the object, and the reply should
 * be the best it can be on either rather than waiting for a release to say
 * anything at all.
 */
export interface SyncOutcome {
  newTransactions?: string[];
  matchedTransactions?: string[];
  updatedAccounts?: string[];
}

/** A row as the reply names it. */
interface Added {
  date: string;
  amount: number;
  payee: string;
  account: string;
}

/** How far back to look for the rows the sync named. */
const WINDOW_DAYS = 120;

function windowStart(): string {
  const from = new Date();
  from.setDate(from.getDate() - WINDOW_DAYS);
  return formatDate(from);
}

/**
 * The rows behind the ids, read per account.
 *
 * A sync that brought in nothing reads nothing: the ids decide which accounts
 * are opened at all.
 */
async function rowsFor(
  ids: Set<string>,
  accounts: Array<{ id: string; name: string }>,
  updated: string[],
): Promise<Added[]> {
  if (ids.size === 0) return [];
  // No end: a bank can date a row ahead, and "today" in UTC is yesterday all
  // morning east of it. Either one left a row that did arrive out of the list.
  const start = windowStart();
  const payees = await api.getPayees();
  const nameOf = new Map(payees.map((p) => [p.id, p.name]));

  const found: Added[] = [];
  // The accounts the engine said it touched, or all of them when it did not
  // say: an older library gives ids without naming the accounts.
  const toRead = updated.length > 0 ? accounts.filter((a) => updated.includes(a.id)) : accounts;
  for (const account of toRead) {
    const rows = (await api.getTransactions(account.id, start, '9999-12-31')) as Array<{
      id: string;
      date: string;
      amount: number;
      payee?: string;
      imported_payee?: string;
    }>;
    for (const row of rows) {
      if (!ids.has(row.id)) continue;
      found.push({
        date: row.date,
        amount: row.amount,
        payee: nameOf.get(row.payee ?? '') ?? row.imported_payee ?? '(no payee)',
        account: account.name,
      });
    }
  }
  return found.sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1));
}

/**
 * The lines that say what came in.
 *
 * How many were added and how many matched an existing row, then the added
 * ones, so the next step can start from the reply rather than from another
 * call. Matched rows are counted and not listed: they are rows the reader
 * already has.
 */
export async function describeSync(
  outcome: SyncOutcome | undefined,
  accounts: Array<{ id: string; name: string }>,
): Promise<string[]> {
  // An older library says nothing about what it did, and saying nothing is
  // better than guessing from a table that other things also write to.
  if (outcome === undefined || outcome === null) return [];

  const added = outcome.newTransactions ?? [];
  const matched = outcome.matchedTransactions ?? [];
  const updated = outcome.updatedAccounts ?? [];

  if (added.length === 0 && matched.length === 0) {
    return ['Nothing new came in.'];
  }

  const lines = [
    `${added.length} new ${added.length === 1 ? 'transaction' : 'transactions'}, ` +
      `${matched.length} matched to rows already there.`,
  ];

  const rows = await rowsFor(new Set(added), accounts, updated);
  if (rows.length > 0) {
    lines.push('');
    const width = Math.max(...rows.map((r) => r.payee.length));
    for (const row of rows) {
      lines.push(
        `  ${row.date}  ${formatMoney(row.amount).padStart(12)}  ${row.payee.padEnd(width)}  ${row.account}`,
      );
    }
  }
  // Ids the engine named and the window did not reach. Saying the count is
  // honest; printing nothing and letting the two figures disagree is not.
  if (rows.length < added.length) {
    lines.push(
      '',
      `${added.length - rows.length} of them are not listed: they are dated more than ` +
        `${WINDOW_DAYS} days ago, which is as far back as this looks.`,
    );
  }
  return lines;
}

/** An open account linked to a bank provider, and which provider. */
export interface LinkedAccount {
  id: string;
  name: string;
  source: string;
}

/**
 * The open linked accounts, in the order the engine syncs them.
 *
 * Read from the column because the public `getAccounts` strips it, the same
 * as `countLinkedAccounts`.
 */
export async function linkedAccounts(): Promise<LinkedAccount[]> {
  const result = await api.runQuery(
    api
      .q('accounts')
      .filter({ closed: false, account_sync_source: { $ne: null } })
      .select(['id', 'name', 'account_sync_source', 'offbudget', 'sort_order']),
  );
  const rows = ((result as { data?: unknown } | undefined)?.data ?? []) as Array<{
    id: string;
    name: string;
    account_sync_source: string;
    offbudget?: boolean;
    sort_order?: number;
  }>;
  return [...rows]
    .sort(
      (a, b) =>
        Number(a.offbudget ?? false) - Number(b.offbudget ?? false) ||
        (a.sort_order ?? 0) - (b.sort_order ?? 0),
    )
    .map((r) => ({ id: r.id, name: r.name, source: r.account_sync_source }));
}

/** One entry of the `errors` list the engine's sync handlers return. */
interface EngineSyncError {
  accountId?: string;
  message?: string;
  category?: string;
  code?: string;
}

/** What `accounts-bank-sync` returns, and each `res` of `simplefin-batch-sync`. */
interface EngineSyncResult {
  errors?: Array<EngineSyncError | null | undefined>;
  newTransactions?: string[];
  matchedTransactions?: string[];
  updatedAccounts?: string[];
}

/** How one account's sync went. */
export interface AccountSync {
  account: LinkedAccount;
  outcome: SyncOutcome;
  /** Set when it failed, with the provider's category and code when it gave them. */
  error?: string;
}

/**
 * The engine's error, with what the provider said.
 *
 * For a provider error the engine's message is only `Failed syncing account
 * "<name>."`; what went wrong is in `category` and `code` (for example
 * `ITEM_ERROR` and `ITEM_LOGIN_REQUIRED`), and `runBankSync` drops both when
 * it throws. That is the half of #300 that said the error did not say what
 * went wrong.
 */
function describeEngineError(error: EngineSyncError): string {
  const message = error.message?.trim() || 'The sync failed and the engine gave no reason.';
  // The Actual server's refusal and not the bank's (#325): on its own it reads
  // as the bank rejecting the user.
  if (usesApiKey() && [message, error.category, error.code].includes('permission-denied')) {
    return `${API_KEY_BANK_SYNC} The server answered: permission-denied.`;
  }
  const provider = [error.category, error.code].filter(Boolean).join(' / ');
  return provider ? `${message} The provider answered: ${provider}.` : message;
}

function fromResult(account: LinkedAccount, res: EngineSyncResult | undefined): AccountSync {
  const errors = (res?.errors ?? []).filter((e): e is EngineSyncError => e != null);
  const outcome: SyncOutcome = {
    newTransactions: res?.newTransactions ?? [],
    matchedTransactions: res?.matchedTransactions ?? [],
    updatedAccounts: res?.updatedAccounts ?? [],
  };
  if (errors.length === 0) return { account, outcome };
  return { account, outcome, error: errors.map(describeEngineError).join(' ') };
}

const EMPTY: SyncOutcome = { newTransactions: [], matchedTransactions: [], updatedAccounts: [] };

/**
 * Sync each account and keep going past the ones that fail (#300).
 *
 * `runBankSync()` with no account already loops over every account and
 * catches each failure, but then throws the first error and drops everything
 * else it learned: which accounts worked, what came in, and the provider's
 * category and code. The caller saw one generic sentence and nothing about
 * the rest.
 *
 * So this calls the handlers `runBankSync` itself calls, the same way, and
 * keeps their answers: SimpleFIN accounts in one batch, because SimpleFIN
 * limits how often it may be asked and the batch is one request, and every
 * other account through `accounts-bank-sync`, one at a time, which is also
 * what the engine does inside that handler. No account is asked more often
 * than a sync from the app would ask it.
 *
 * A failure of a whole call, rather than one account inside it, is reported
 * against the accounts that call was for, and the rest still run.
 */
export async function syncEachAccount(accounts: LinkedAccount[]): Promise<AccountSync[]> {
  const send = getInternal().send as unknown as (name: string, args: unknown) => Promise<unknown>;
  const results = new Map<string, AccountSync>();

  const simpleFin = accounts.filter((a) => a.source === 'simpleFin');
  if (simpleFin.length > 0) {
    try {
      const batch = ((await send('simplefin-batch-sync', { ids: simpleFin.map((a) => a.id) })) ??
        []) as Array<{ accountId: string; res?: EngineSyncResult }>;
      for (const account of simpleFin) {
        const entry = batch.find((b) => b.accountId === account.id);
        results.set(
          account.id,
          entry
            ? fromResult(account, entry.res)
            : { account, outcome: EMPTY, error: 'SimpleFIN returned nothing for this account.' },
        );
      }
    } catch (error) {
      for (const account of simpleFin) {
        results.set(account.id, { account, outcome: EMPTY, error: describeError(error) });
      }
    }
  }

  for (const account of accounts) {
    if (account.source === 'simpleFin') continue;
    try {
      const res = (await send('accounts-bank-sync', { ids: [account.id] })) as EngineSyncResult;
      results.set(account.id, fromResult(account, res));
    } catch (error) {
      results.set(account.id, { account, outcome: EMPTY, error: describeError(error) });
    }
  }

  return accounts.map((a) => results.get(a.id)!);
}

/**
 * One line per account, then what came in across all of them.
 *
 * The rows that came in are listed once, by `describeSync`, with the account
 * on each line (#221); the per-account lines carry the counts and the errors.
 */
export async function describeEachSync(
  synced: AccountSync[],
  accounts: Array<{ id: string; name: string }>,
): Promise<string[]> {
  const failed = synced.filter((s) => s.error !== undefined);
  const header =
    failed.length === 0
      ? `Bank sync completed for ${synced.length} linked ${synced.length === 1 ? 'account' : 'accounts'}.`
      : `Bank sync ran for ${synced.length} linked ${synced.length === 1 ? 'account' : 'accounts'}: ` +
        `${synced.length - failed.length} synced, ${failed.length} failed.`;

  const lines = [header, ''];
  for (const s of synced) {
    const added = s.outcome.newTransactions?.length ?? 0;
    const matched = s.outcome.matchedTransactions?.length ?? 0;
    const counts = `${added} new, ${matched} matched`;
    lines.push(
      s.error === undefined ? `  ${s.account.name}: ${counts}.` : `  ${s.account.name}: FAILED. ${s.error}`,
    );
  }

  const total: SyncOutcome = {
    newTransactions: synced.flatMap((s) => s.outcome.newTransactions ?? []),
    matchedTransactions: synced.flatMap((s) => s.outcome.matchedTransactions ?? []),
    updatedAccounts: synced.flatMap((s) => s.outcome.updatedAccounts ?? []),
  };
  // Nothing to add when every account failed: "nothing new came in" would
  // read as a sync that worked.
  if (failed.length < synced.length) lines.push('', ...(await describeSync(total, accounts)));
  return lines;
}
