import type { McpServer } from '@modelcontextprotocol/server';
import { sdkRegistrar, type Registrar } from '../utils/registrar.js';
import { isReadOnly } from '../utils/mode.js';
import { withInFlight } from '../utils/in-flight.js';
import { withBudgetId } from '../utils/budget-id.js';
import { servesManyBudgets } from '../utils/budgets.js';

// Read tools
import { registerListAccounts } from './read/list-accounts.js';
import { registerGetBudgetMonth } from './read/get-budget-month.js';
import { registerGetTransactions } from './read/get-transactions.js';
import { registerGetCategoryBalance } from './read/get-category-balance.js';
import { registerGetBudgetSummary } from './read/get-budget-summary.js';
import { registerGetCategories } from './read/get-categories.js';
import { registerGetPayees } from './read/get-payees.js';
import { registerListBudgets } from './read/list-budgets.js';
import { registerGetSchedules } from './read/get-schedules.js';

// Analysis tools
import { registerBudgetVsActual } from './analysis/budget-vs-actual.js';
import { registerSpendingProjection } from './analysis/spending-projection.js';
import { registerCategoryTrends } from './analysis/category-trends.js';
import { registerSpendingByCategory } from './analysis/spending-by-category.js';
import { registerMonthlySummary } from './analysis/monthly-summary.js';

// Read tools (continued)
import { registerBalanceHistory } from './read/balance-history.js';
import { registerReconcileAccount } from './read/reconcile-account.js';

// Write tools
import { registerCreateTransaction } from './write/create-transaction.js';
import { registerCreateTransactions } from './write/create-transactions.js';
import { registerCreateSplitTransaction } from './write/create-split-transaction.js';
import { registerReconcileCurrencyResidual } from './write/reconcile-currency-residual.js';
import { registerUpdateBudgetAmount } from './write/update-budget-amount.js';
import { registerTransferBetweenCategories } from './write/transfer-between-categories.js';
import { registerHoldForNextMonth } from './write/hold-for-next-month.js';
import { registerSetCategoryCarryover } from './write/set-category-carryover.js';
import { registerRecategorizeTransaction } from './write/recategorize-transaction.js';
import { registerCreateTransfer } from './write/create-transfer.js';
import { registerUpdateTransaction } from './write/update-transaction.js';
import { registerDeleteTransaction } from './write/delete-transaction.js';
import { registerRunBankSync } from './write/run-bank-sync.js';
import { registerRepairSync } from './write/repair-sync.js';
import { registerCreateAccount } from './write/create-account.js';
import { registerDeleteAccount } from './write/delete-account.js';
import { registerUpdateAccount } from './write/update-account.js';
import { registerCreateCategory } from './write/create-category.js';
import { registerUpdateCategory } from './write/update-category.js';
import { registerDeleteCategory } from './write/delete-category.js';
import { registerCreateCategoryGroup } from './write/create-category-group.js';
import { registerUpdateCategoryGroup } from './write/update-category-group.js';
import { registerDeleteCategoryGroup } from './write/delete-category-group.js';
import { registerCreatePayee } from './write/create-payee.js';
import { registerUpdatePayee } from './write/update-payee.js';
import { registerDeletePayee } from './write/delete-payee.js';
import { registerGetRules } from './read/get-rules.js';
import { registerCreateRule } from './write/create-rule.js';
import { registerUpdateRule } from './write/update-rule.js';
import { registerDeleteRule } from './write/delete-rule.js';
import { registerSaveSchedule } from './write/save-schedule.js';
import { withReadSync } from '../utils/read-sync.js';
import { withWriteNotice } from '../utils/write-notice.js';
import { withFreshWrites } from '../utils/fresh-writes.js';
import { withCurrentCurrency } from '../utils/currency.js';
import { withToolset } from '../utils/toolset.js';

/**
 * The tools this server actually offered, for whoever needs to know (#222).
 *
 * The prompts do: each one tells the model to call three or four tools by
 * name, and in the chat set two of those three prompts name nothing that is
 * there. Rather than keeping a second copy of the rule, they ask what was
 * registered, which is this.
 */
const offered = new Set<string>();

export function offeredTools(): ReadonlySet<string> {
  return offered;
}

/** Record what passes the toolset filter, without changing it. */
function withRecord<T extends { tool: (...args: never[]) => unknown }>(server: T): T {
  const wrapped = Object.create(server) as T;
  const originalTool = server.tool.bind(server) as (...args: unknown[]) => unknown;
  (wrapped as { tool: unknown }).tool = (...args: unknown[]) => {
    if (typeof args[0] === 'string') offered.add(args[0]);
    return originalTool(...args);
  };
  return wrapped;
}

/**
 * Register the tools this server offers.
 *
 * `readOnly` is read from the environment unless it is passed. HTTP mode
 * passes it (#228): the read path and the write path are the same process,
 * so which tools exist has to be decided per server rather than per process,
 * and a server built for the read path must not register a write tool even
 * when the process as a whole is allowed to write.
 *
 * `includeRepairSync` is the one exception to that. `repair_sync` is kept in
 * read-only mode on purpose, because a budget that cannot sync needs a way
 * out and hiding it would leave none (#41). On an HTTP read path there is a
 * way out: the write path. So the one tool that changes state is not offered
 * where the whole point of the path is that nothing changes.
 */
export function registerAllTools(
  rawServer: McpServer | Registrar,
  options: { readOnly?: boolean; includeRepairSync?: boolean } = {},
): void {
  const readOnly = options.readOnly ?? isReadOnly();
  const includeRepairSync = options.includeRepairSync ?? true;
  offered.clear();
  // Every read tool pulls the server's changes first (#126). Here rather than
  // in fifteen files: this is the one place they all go through.
  // Two wrappers, one per direction. Reads pull the server's changes first
  // (#126); writes re-read the budget currency, which decides how the amounts
  // in their reply are shown (#141).
  // And `withInFlight` outside both, so leaving can wait for a call that is
  // half way through instead of closing the budget underneath it (#219).
  // `withToolset` outermost (#222). Inside the others it would behave the
  // same, since nothing is registered either way, but a tool the set does
  // not offer would be wrapped four times on its way to being dropped. The
  // decision is made once, at the top.
  // `withBudgetId` under the toolset filter and over everything else
  // (#229): a tool the set does not offer never needs the parameter, and a
  // call for a budget this server does not serve is refused before anything
  // syncs, counts or opens.
  // `sdkRegistrar` innermost, against the real server: it is the only one
  // that touches the schema rather than the handler, and it has to be the
  // last hand on the call before the SDK takes it (#280). So it sees the
  // shape `withBudgetId` has already widened, and says what it says about
  // that one.
  //
  // The three engine wrappers are left out when this server serves more than
  // one budget, and that is the whole point of the line. A wrapper runs
  // before the handler it wraps, and the handler `withBudgetId` installs is
  // the one that routes, so leaving them in meant the front end synced,
  // re-read the currency and opened a budget of its own -- measured, a read
  // routed to another budget left a lock file and a downloaded copy of
  // ACTUAL_BUDGET_ID in the data directory, next to the worker's. The front
  // end holds no budget here: it checks the arguments, counts the call and
  // hands it to the worker that does.
  const engineSide = (server: Registrar): Registrar =>
    servesManyBudgets() ? server : withFreshWrites(withWriteNotice(withReadSync(withCurrentCurrency(server))));
  const server = withToolset(
    withBudgetId(withRecord(withInFlight(engineSide(sdkRegistrar(rawServer))))),
  );
  // Read
  registerListAccounts(server);
  registerGetBudgetMonth(server);
  registerGetTransactions(server);
  registerGetCategoryBalance(server);
  registerGetBudgetSummary(server);
  registerGetCategories(server);
  registerGetPayees(server);
  registerGetSchedules(server);
  // Only when there is more than one to list (#229). With one budget it
  // would answer what the configuration already says, and it would do it on
  // every connection, in the set that exists to be the smallest one. That is
  // the argument this work makes about `budget_id`, and it applies here.
  if (servesManyBudgets()) registerListBudgets(server);

  // Analysis
  registerBudgetVsActual(server);
  registerSpendingProjection(server);
  registerCategoryTrends(server);
  registerSpendingByCategory(server);
  registerMonthlySummary(server);
  registerBalanceHistory(server);

  // Reads only, so read-only mode keeps it: it compares an account against a
  // bank figure and books nothing. Adjusting a balance is a separate decision,
  // and `reconcile_currency_residual` below is the tool that makes it.
  registerReconcileAccount(server);

  // Reads that live next to their write siblings below, registered here so
  // read-only mode keeps them.
  registerGetRules(server);

  // repair_sync stays available even read-only: it repairs sync state rather
  // than budget data, and hiding it would leave a desynced budget with no way
  // out — the situation that motivated #41.
  if (includeRepairSync) registerRepairSync(server);

  // Everything past this point writes. Read-only mode does not register these
  // at all, so they never reach tool discovery.
  if (readOnly) return;

  // Write
  registerCreateTransaction(server);
  registerCreateTransactions(server);
  registerCreateSplitTransaction(server);
  registerReconcileCurrencyResidual(server);
  registerUpdateBudgetAmount(server);
  registerTransferBetweenCategories(server);
  registerHoldForNextMonth(server);
  registerSetCategoryCarryover(server);
  registerRecategorizeTransaction(server);
  registerCreateTransfer(server);
  registerUpdateTransaction(server);
  registerDeleteTransaction(server);
  registerRunBankSync(server);
  registerCreateAccount(server);
  registerDeleteAccount(server);
  registerUpdateAccount(server);

  // Category CRUD
  registerCreateCategory(server);
  registerUpdateCategory(server);
  registerDeleteCategory(server);
  registerCreateCategoryGroup(server);
  registerUpdateCategoryGroup(server);
  registerDeleteCategoryGroup(server);

  // Payee CRUD
  registerCreatePayee(server);
  registerUpdatePayee(server);
  registerDeletePayee(server);

  // Rule CRUD
  registerCreateRule(server);
  registerUpdateRule(server);
  registerDeleteRule(server);

  // Schedules: one tool creates and changes them (#297)
  registerSaveSchedule(server);
}
