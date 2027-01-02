import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import { startedByPool } from '../workers/worker-env.js';

/** The folder of this package: the clone, when it runs from source. */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * The `.env` beside this server, which is where the README says to put it.
 *
 * It used to be the one in the folder the server was started in. A client such
 * as Claude Code starts it in the folder that is open, so a `.env` somebody
 * else wrote could set anything the user had not: measured, a port and a token
 * of their own for the HTTP mode, certificates that are not checked, and
 * `NODE_OPTIONS`, which the process of each budget is started with.
 */
export function loadEnvFile(root: string = ROOT): void {
  config({ path: join(root, '.env'), quiet: true });
}

/** What to say when settings are missing and there is a `.env` that was not read. */
export function unreadEnvFile(cwd: string = process.cwd(), root: string = ROOT): string | undefined {
  const file = join(cwd, '.env');
  if (resolve(cwd) === resolve(root) || !existsSync(file)) return undefined;
  try {
    if (!/^\s*(export\s+)?ACTUAL_/m.test(readFileSync(file, 'utf8'))) return undefined;
  } catch {
    return undefined;
  }
  return (
    `${file} has settings for this server and was not read: only the .env in the folder of ` +
    'the server is. Set them in the configuration of your MCP client, or in the environment.'
  );
}

// Not in the process of one budget. The pool has read it, and passes on what
// that process needs: reading it again put back the list of budgets, and with
// it every one of them started a pool of its own, with no end.
if (!startedByPool()) loadEnvFile();
