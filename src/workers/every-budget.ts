import path from 'node:path';
import { configuredBudgetIds } from '../utils/budgets.js';
import { effectiveDataDir } from '../utils/data-dir-lock.js';
import { encryptionPasswordFor } from './worker-env.js';

/**
 * Run a check once per budget this configuration serves, one after another.
 *
 * For the two commands that check a connection and leave. They opened the
 * budget in `ACTUAL_BUDGET_ID` and nothing else, so a server set up with only
 * `ACTUAL_BUDGET_IDS`, which runs, was told that its connection had failed.
 *
 * Each budget gets the folder and the password its worker would have, so what
 * is checked is what will run, and the download is not done again. Changing
 * the environment is fine here and nowhere else: this process does nothing
 * after this.
 *
 * With one budget nothing is changed and `check` runs once.
 */
export async function everyBudget(check: (budgetId?: string) => Promise<void>): Promise<void> {
  const ids = configuredBudgetIds();
  if (ids.length < 2) return await check();

  // All of it first: both are worked out from what is replaced below.
  const root = effectiveDataDir();
  const budgets = ids.map((id) => ({ id, password: encryptionPasswordFor(id) }));
  delete process.env.ACTUAL_BUDGET_IDS;
  for (const { id, password } of budgets) {
    process.env.ACTUAL_BUDGET_ID = id;
    process.env.ACTUAL_DATA_DIR = path.join(root, 'budgets', id);
    if (password === undefined) delete process.env.ACTUAL_ENCRYPTION_PASSWORD;
    else process.env.ACTUAL_ENCRYPTION_PASSWORD = password;
    await check(id);
  }
}
