#!/usr/bin/env node

// First, so that everything below sees what it sets.
import { unreadEnvFile } from './utils/load-env.js';
// Before anything that imports `@actual-app/api`: the bundle captures
// `globalThis.fetch` when it loads, so a wrapper installed later is never
// seen. Gives every SDK request a deadline it otherwise does not have (#99).
import './utils/http-timeout.js';
import type { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { startedByPool } from './workers/worker-env.js';
import { everyBudget } from './workers/every-budget.js';
import { createMcpServer } from './mcp-server.js';
import { serveOverStdio } from './stdio.js';
import { isReadOnly } from './utils/mode.js';
import { chosenToolset, unrecognisedToolset } from './utils/toolset.js';
import {
  httpRequested,
  httpHalfConfigured,
  readHttpConfig,
  displayHost,
  READ_PATH,
  WRITE_PATH,
} from './utils/http-config.js';
import { startHttpServer } from './http.js';
import { WorkerPool } from './workers/pool.js';
import { reportToPool } from './workers/report.js';
import { usePool } from './workers/current.js';
import { servesManyBudgets } from './utils/budgets.js';
import { encryptionPasswordsProblem } from './workers/worker-env.js';
import { budgetsProblem } from './utils/budgets.js';
import { connectionSettled, ensureConnection, shutdown } from './connection.js';
import { installExitPaths } from './utils/orderly-exit.js';
import { startLeaving, whenIdle } from './utils/in-flight.js';
import { installProcessGuards } from './utils/process-guards.js';
import { describeError } from './utils/errors.js';
import * as api from '@actual-app/api';

import { packageVersion } from './utils/version.js';
import { ensureNativeBinding } from './utils/native-binding.js';
import { assertSupportedRuntime } from './utils/runtime-check.js';
import { serverUrlProblem } from './utils/server-url.js';
import { readEnv } from './utils/env.js';
import { sendConsoleToStderr } from './utils/console-to-stderr.js';

// stdout carries the protocol, and the engine prints as it works, so the
// console goes to stderr before anything can print. A worker keeps it: it
// is this same entry point, and the front end reads its stderr.
const restoreConsole = sendConsoleToStderr();

// #39: keep a rejection from inside @actual-app/api (e.g. a failed budget
// download) from killing the process under Node's default
// --unhandled-rejections=throw (the default since Node 15). Installed before
// anything that can reject — including --verify, which awaits the very call
// whose stray rejections motivated this.
installProcessGuards();

// A `.env` in the folder this was started in used to be read. Somebody who
// relied on that is told once, and not again by the process of each budget.
const unreadEnv = startedByPool() ? undefined : unreadEnvFile();
if (unreadEnv !== undefined) console.error(`[actual-budget-mcp] ${unreadEnv}`);

// --version / -v: answered before anything else, and before any config is
// required. Typing it used to fall through to startup validation and print
// "Missing required environment variables", which answers a question nobody
// asked and hides the one they did.
if (process.argv.includes('--version') || process.argv.includes('-v')) {
  // On stdout, where whoever asked is reading: this answers and leaves, so
  // there is no protocol on it to contaminate.
  restoreConsole();
  console.log(packageVersion);
  process.exit(0);
}

// Which runtime is actually running this, and which SQLite binary it will use.
// One line on stderr, where MCP clients keep their logs. It is the first thing
// a bug report needs and the one thing the reporter cannot look up: the ABI
// decides whether the bundled binary can load at all, and a host that ships its
// own Node does not advertise which one.
//
// Runs before any database is opened. `bindings` resolves the binary lazily,
// inside the Database constructor, so this is early enough by a wide margin.
// Before the binding, and before anything can open a database: under Node
// older than 22.14 the SQLite binary segfaults instead of failing, so there is
// nothing to report afterwards. Measured on 22.13.1: exit 139, no message.
assertSupportedRuntime();

const binding = ensureNativeBinding();
console.error(
  `[actual-budget-mcp] ${packageVersion} on node ${process.version} ` +
    `(abi ${process.versions.modules}, napi ${process.versions.napi ?? '?'}, ` +
    `${process.platform}-${process.arch}) ` +
    // `abi-install`, not `sqlite`. What this reports is whether an ABI-keyed
    // binary was copied into place, which from better-sqlite3 13 never happens
    // and never needs to: the binaries are N-API and the package resolves its
    // own. Labelled `sqlite=not-bundled`, it read as "this build has no SQLite"
    // on a bundle carrying eight binaries -- and people paste this line into
    // issues, so it has to be true on its face.
    `exec=${process.execPath} abi-install=${binding.status}` +
    (binding.detail ? ` (${binding.detail})` : ''),
);

// An address with credentials in it cannot work: the HTTP client refuses a
// URL that carries them before it sends anything, so a server configured
// that way answers "nothing is listening" to every call and keeps the
// password in its logs while it does. Refused here, before anything is
// opened, and the message shows the address already redacted (#275).
const urlProblem = serverUrlProblem(readEnv('ACTUAL_SERVER_URL'));
if (urlProblem !== undefined) {
  console.error(`[actual-budget-mcp] ${urlProblem}`);
  process.exit(1);
}

// The map of encryption passwords, checked where the rest of the
// configuration is: a worker given no password for an encrypted budget
// fails on its own, minutes later, with a message about decryption (#229).
// The budget list, before anything is opened: with workers the front end
// never connects, so the check inside `getConfig` would not run here until
// a worker did it, one process too late to say it plainly (#229).
const budgetListProblem = budgetsProblem();
if (budgetListProblem !== undefined) {
  console.error(`[actual-budget-mcp] ${budgetListProblem}`);
  process.exit(1);
}

const passwordsProblem = encryptionPasswordsProblem();
if (passwordsProblem !== undefined) {
  console.error(`[actual-budget-mcp] ${passwordsProblem}`);
  process.exit(1);
}

// --verify flag: test connection and exit (restore stdout for user output)
if (process.argv.includes('--verify')) {
  restoreConsole();
  try {
    console.log('Verifying connection to Actual Budget...\n');
    let failed = 0;
    await everyBudget(async (budgetId) => {
      try {
        await ensureConnection();
        const accounts = await api.getAccounts();
        const open = accounts.filter((a) => !a.closed);
        const groups = await api.getCategoryGroups();
        console.log(budgetId === undefined ? 'Connected successfully!' : `Connected to ${budgetId}`);
        console.log(`  Accounts: ${open.length}`);
        console.log(`  Category groups: ${groups.length}`);
      } catch (error) {
        if (budgetId === undefined) throw error;
        // The others are still worth knowing about.
        failed++;
        console.error(`Connection to ${budgetId} failed: ${describeError(error)}`);
      }
      await shutdown();
    });
    if (failed > 0) process.exit(1);
    console.log('\nYour MCP server is ready to use.');
    process.exit(0);
  } catch (error) {
    console.error(`Connection failed: ${describeError(error)}`);
    process.exit(1);
  }
}

// HTTP is opt-in and stdio is the default: setting a port is what asks for
// it (#228). The configuration is checked before anything is registered or
// opened, and every reason it cannot be served is printed at once, because a
// deployment corrected one line at a time with a restart between each is how
// an operator ends up guessing.
const overHttp = httpRequested() && !startedByPool();
// A token and a host set, and no port: that is an HTTP deployment with one
// line missing, and starting quietly on stdio answers nothing and looks
// like the server is up.
const halfConfigured = httpHalfConfigured();
if (halfConfigured.length > 0) {
  console.error(
    `[actual-budget-mcp] ${halfConfigured.join(', ')} ${halfConfigured.length === 1 ? 'is' : 'are'} ` +
      'set and ACTUAL_HTTP_PORT is not, so there is nothing to serve them on. Set a port, ' +
      'or unset these to run over stdio.',
  );
  process.exit(1);
}
const http = overHttp ? readHttpConfig() : undefined;
if (http !== undefined && http.config === undefined) {
  for (const problem of http.problems) {
    console.error(`[actual-budget-mcp] ${problem}`);
  }
  process.exit(1);
}

if (isReadOnly()) {
  // stderr, never stdout: stdout carries JSON-RPC.
  console.error(
    '[actual-budget-mcp] read-only mode: write tools are hidden from discovery. ' +
      'Unset ACTUAL_READ_ONLY to enable them.',
  );
}

const unrecognised = unrecognisedToolset();
if (unrecognised !== undefined) {
  console.error(
    `[actual-budget-mcp] ACTUAL_TOOLSET is "${unrecognised}", which is not "chat" or ` +
      '"full". Offering every tool.',
  );
}

if (chosenToolset() === 'chat') {
  // Said for the same reason the line above is: a tool that is missing
  // because of a setting looks exactly like a tool that is missing because
  // something is broken, and only one of those is worth investigating.
  console.error(
    '[actual-budget-mcp] chat toolset: the everyday tools are offered and the ones for ' +
      'setting up and repairing a budget are not. Set ACTUAL_TOOLSET=full for all of them.',
  );
}

// Signals, and the way a stdio client really leaves: end-of-file on stdin.
// Nothing watched for that, so a client that went away left this process
// running with its data directory held (#207), and from Actual 26.11 with a
// session on the server that nothing ever clears (#219).
//
// Before the budget is opened, not after: the first download can take
// minutes, a client that gives up during it closes stdin, and a listener
// registered afterwards never hears the event that already happened.
// Measured: ending stdin while the budget was still downloading left the
// process running until it was killed.
// One worker per budget, when there is more than one (#229). With one
// budget there is no pool, no child process and nothing routed: this
// process opens the budget itself, as it always has.
// And never in a process a pool started, whatever its environment says.
const pool = servesManyBudgets() && !startedByPool() ? new WorkerPool() : undefined;
/** The stdio server, kept so that a worker can speak to its pool. */
let stdioServer: McpServer | undefined;
usePool(pool);

installExitPaths({
  stop: async () => {
    // The workers first: each one signs out of the Actual server on its way
    // down, which is what clears the session 26.11 keeps, and this process
    // has nothing of its own to close when it is only routing.
    await pool?.stop();
    await shutdown();
  },
  // Tool calls and the first connection both count as work in flight: one
  // must not be cut in half, and the other is what opened the session that
  // the shutdown is there to close.
  whenIdle: async () => {
    await Promise.all([whenIdle(), connectionSettled()]);
  },
  // Nothing new from the moment the exit starts, so a request still in the
  // pipe is refused instead of reaching a budget that is being closed.
  stopAccepting: startLeaving,
  exit: (code) => process.exit(code),
  // Only stdio leaves that way. An HTTP server's clients arrive and go over
  // the network, and a container started detached has no stdin at all.
  stdin: overHttp ? undefined : process.stdin,
  signals: process,
});

if (http?.config !== undefined) {
  const config = http.config;
  await startHttpServer(config);
  console.error(
    `[actual-budget-mcp] HTTP on http://${displayHost(config.host)}:${config.port}, ` +
      `${READ_PATH} reads` +
      (config.writeToken === undefined
        ? ' and nothing writes: set ACTUAL_HTTP_WRITE_TOKEN for a write path'
        : `, ${WRITE_PATH} writes`),
  );
} else if (startedByPool()) {
  // A worker talks only to its own pool, which opens with `initialize`, and
  // it needs the server at hand to report its budget's name.
  stdioServer = createMcpServer();
  await stdioServer.connect(new StdioServerTransport());
} else {
  serveOverStdio(() => void openBudget());
}

// Over stdio the budget is opened when the client starts using the server;
// everywhere else, now.
if (overHttp || startedByPool()) await openBudget();

/**
 * Validate the connection before the first tool call, so configuration
 * errors surface at once instead of on that call.
 *
 * Not when there is a pool: this process opens no budget then, and opening
 * one here would take a lock and a session for a budget a worker is about to
 * open properly (#229). The workers validate the same configuration, each on
 * its first call, and say so with the same words.
 */
async function openBudget(): Promise<void> {
  if (pool !== undefined) return;
  try {
    await ensureConnection();
    // With the budget open, a worker tells the pool its name. Anywhere else
    // this does nothing at all (#229).
    if (stdioServer !== undefined) await reportToPool(stdioServer);
  } catch (error) {
    console.error(`Startup validation failed: ${describeError(error)}`);
    // Don't exit — let the MCP server stay alive so the error reaches the client
    // on the first tool call via ensureConnection's error propagation
  }
}
