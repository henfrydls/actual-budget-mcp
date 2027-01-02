#!/usr/bin/env node

// First, so that everything below sees what it sets.
import './utils/load-env.js';
// Before anything that imports `@actual-app/api`, for the reason given in
// `src/index.ts`. This entry point needs it most: it is the command someone
// runs *because* the server is not answering, and without the deadline it is
// the one that waits five minutes to say so.
import './utils/http-timeout.js';
import * as api from '@actual-app/api';
import { ensureConnection, shutdown } from './connection.js';
import { usesApiKey } from './utils/api-key.js';
import { readEnv } from './utils/env.js';
import { formatMoney } from './utils/money.js';
import { describeError } from './utils/errors.js';
import { withoutCredentials } from './utils/redact.js';
import { cleanConsole } from './utils/console-to-stderr.js';
import { serverUrlProblem } from './utils/server-url.js';
import { servesManyBudgets } from './utils/budgets.js';
import { everyBudget } from './workers/every-budget.js';
import { pathToFileURL } from 'node:url';

/** The variable the server signs in with, never its value. */
function credentialInUse(): string {
  const password = readEnv('ACTUAL_PASSWORD') !== undefined;
  if (readEnv('ACTUAL_SESSION_TOKEN') !== undefined) {
    return (
      `ACTUAL_SESSION_TOKEN (${usesApiKey() ? 'API key' : 'session token'})` +
      (password ? '. ACTUAL_PASSWORD is set too, and is not used' : '')
    );
  }
  return password ? 'ACTUAL_PASSWORD' : 'none, ACTUAL_PASSWORD and ACTUAL_SESSION_TOKEN are empty';
}

/** Shown before the download, so a wrong budget id can be corrected from it. */
async function listBudgets(): Promise<void> {
  console.log('   Connected!\n');
  console.log('2. Listing available budgets...');
  let budgets: Awaited<ReturnType<typeof api.getBudgets>> | undefined;
  try {
    budgets = await api.getBudgets();
  } catch {
    // Only a help. The download asks the server again and explains the failure.
  }
  if (budgets === undefined) {
    console.log('   The server did not give the list.');
  } else if (budgets.length === 0) {
    console.log('   No budgets found on server.');
    if (usesApiKey()) {
      console.log('   An API key only shows the budgets it was created for.');
    } else if (!readEnv('ACTUAL_PASSWORD') && !readEnv('ACTUAL_SESSION_TOKEN')) {
      console.log('   This may mean the server requires a password. Set ACTUAL_PASSWORD in .env');
    }
  } else {
    console.log(`   Found ${budgets.length} budget(s):`);
    for (const b of budgets) {
      console.log(`   - ${b.name || '(unnamed)'} | ID: ${b.cloudFileId || b.id || 'unknown'}`);
    }
  }
  console.log('\n3. Downloading budget...');
}

export async function testConnection() {
  // Read as the server reads them, so this says something about the server (#349).
  const serverUrl = readEnv('ACTUAL_SERVER_URL');
  const budgetId = readEnv('ACTUAL_BUDGET_ID');

  console.log('=== Actual Budget MCP - Connection Test ===\n');

  // Check env vars
  const missing: string[] = [];
  if (!serverUrl) missing.push('ACTUAL_SERVER_URL');
  if (!budgetId && !servesManyBudgets()) missing.push('ACTUAL_BUDGET_ID');

  if (missing.length > 0) {
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    console.error('\nCreate a .env file in the folder of this server with:');
    console.error('  ACTUAL_SERVER_URL=http://localhost:5006');
    console.error('  ACTUAL_BUDGET_ID=your-budget-sync-id');
    console.error('  ACTUAL_PASSWORD=your-password  (optional, leave empty if no password)');
    console.error('  ACTUAL_SESSION_TOKEN=...       (instead of the password: a session token or an API key)');
    process.exit(1);
  }

  // Without the credentials it may carry: this output is what people paste
  // into an issue when the connection does not work (#275).
  const urlProblem = serverUrlProblem(serverUrl);
  if (urlProblem) {
    console.error(urlProblem);
    process.exit(1);
  }

  let failed = 0;
  await everyBudget(async (id) => {
    if (!(await testBudget(serverUrl!, id ?? budgetId!))) failed++;
  });
  if (failed > 0) process.exit(1);
  console.log('\n=== All tests passed! MCP server is ready to use. ===');
}

/** One budget, from signing in to its figures. Whether all of it worked. */
async function testBudget(serverUrl: string, budgetId: string): Promise<boolean> {
  console.log(`Server URL: ${withoutCredentials(serverUrl)}`);
  console.log(`Budget ID:  ${budgetId}`);
  console.log(`Credential: ${credentialInUse()}`);
  console.log(`Encryption: ${readEnv('ACTUAL_ENCRYPTION_PASSWORD') ? 'Yes' : 'No'}`);
  console.log('');

  try {
    // Steps 1 to 3 are the server's own connection, so the two cannot differ
    // in which credential they use or in what they say about it.
    console.log('1. Connecting to server...');
    await ensureConnection({ afterSignIn: listBudgets });
    console.log('   Budget loaded!\n');

    // Step 4: List accounts
    console.log('4. Fetching accounts...');
    const accounts = await api.getAccounts();
    const openAccounts = accounts.filter(a => !a.closed);
    console.log(`   Found ${openAccounts.length} open accounts:\n`);

    for (const account of openAccounts) {
      const balance = await api.getAccountBalance(account.id);
      const type = account.offbudget ? 'off-budget' : 'on-budget';
      console.log(`   ${account.name} (${type}): ${formatMoney(balance)}`);
    }

    // Step 5: List categories
    console.log('\n5. Fetching category groups...');
    const groups = await api.getCategoryGroups();
    console.log(`   Found ${groups.length} category groups:\n`);

    for (const group of groups) {
      const catCount = group.categories?.length || 0;
      console.log(`   ${group.name} (${catCount} categories)`);
    }

    // Step 6: Budget month
    const now = new Date();
    const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    console.log(`\n6. Fetching budget for ${currentMonth}...`);
    const budget = await api.getBudgetMonth(currentMonth);
    console.log(`   To Be Budgeted: ${formatMoney(budget.toBudget)}`);
    console.log(`   Total Income:   ${formatMoney(budget.totalIncome)}`);
    console.log(`   Total Spent:    ${formatMoney(budget.totalSpent)}`);

    await shutdown();
    return true;
  } catch (error) {
    // The connection's own messages already name the variable to look at.
    console.error(`\nError: ${describeError(error)}`);

    try { await shutdown(); } catch { /* ignore */ }
    return false;
  }
}

// Run when this file is the command, so a test can call the function
// without the whole script running on import.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // This output is what gets pasted into an issue.
  cleanConsole();
  testConnection();
}
