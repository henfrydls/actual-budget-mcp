import { readEnv } from './env.js';

/**
 * Actual API keys, which arrive in the same variable as a session token (#325).
 *
 * From 26.12 the app can create keys for one or more budgets, and
 * `@actual-app/api` takes one where a session token goes. So there is no
 * variable of its own for it: what tells the two apart is the prefix, which
 * is also what the Actual server itself goes by.
 */
const PREFIX = 'actual_';

export function isApiKey(value: string | undefined): boolean {
  return value !== undefined && value.trim().startsWith(PREFIX);
}

/** Whether this server is configured to connect with an API key. */
export function usesApiKey(): boolean {
  return isApiKey(readEnv('ACTUAL_SESSION_TOKEN'));
}

/**
 * What the server's refusal can mean, and no more than that.
 *
 * A server older than 26.12 answers a key exactly as a current one answers a
 * revoked key, so the message names both and does not pick.
 */
export const API_KEY_REFUSED =
  'The Actual server did not accept the API key in ACTUAL_SESSION_TOKEN. Either the key ' +
  'is no longer valid, for example because it was revoked, or the server is older than ' +
  'Actual 26.12, the first version with API keys. Keys are listed in Actual under ' +
  'Settings > General > Security > API keys. After changing the key, restart this server.';

/** The same refusal once the budget is open, when the server has already taken the key. */
export const API_KEY_STOPPED_WORKING =
  'The Actual server no longer accepts the API key in ACTUAL_SESSION_TOKEN: it may have ' +
  'been revoked, or lost its access to this budget. Keys are listed in Actual under ' +
  'Settings > General > Security > API keys. After changing the key, restart this server.';

/**
 * A key refused by the bank sync part of the server.
 *
 * Keys reach the bank connections a server shares between budgets only when
 * they were created with that permission, and it cannot be added later.
 */
export const API_KEY_BANK_SYNC =
  'The API key in ACTUAL_SESSION_TOKEN does not have permission for this bank connection. ' +
  'It takes a key created with "Allow bank sync using shared connections" ticked.';

/** How a lost session is described, since a key does not expire. */
export function sessionLost(): string {
  return usesApiKey()
    ? 'Actual had dropped the session this server opened with its API key'
    : 'The session with the Actual server had expired';
}
