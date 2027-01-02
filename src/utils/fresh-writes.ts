import { ensureConnection } from '../connection.js';
import { describeError } from './errors.js';
import type { McpServerLike } from './read-sync.js';
import { makeQueue } from './serialize.js';
import { currentSyncScope, pullFresh, syncedSince, type SyncOutcome } from './sync-clock.js';

/**
 * Every write waits its turn and starts from what the server has.
 *
 * Most write tools read the copy this process had and decided with it. Nothing
 * had to race: a figure changed in the app and then a delta here wrote over it,
 * and a category deleted in the app was still accepted as the one to move
 * transactions to, which left them with none.
 *
 * Here and not in each tool, like the reads: this is where they all go through,
 * and a tool added later cannot forget it.
 */

/**
 * How long after it arrives a write can still start, in milliseconds.
 *
 * MCP clients give a call 60 seconds by default and then tell the model that it
 * failed, and the model tries again. So a write that would start late does not
 * start: waiting its turn and the pull fit in this, and the push that follows
 * is cut short of the minute by `PUSH_WAIT_MS`.
 */
export const START_BY_MS = 35_000;

/** How long to wait for the server's changes before a write. */
export const PULL_WAIT_MS = 15_000;

/**
 * The tools that only add something, which go ahead without the server.
 *
 * They do not depend on what was there. Everything else changes or removes
 * something, or works out a figure from it, and is refused when the copy cannot
 * be checked. A tool that is not named here is in that second group.
 */
export const ADDS_ONLY: ReadonlySet<string> = new Set([
  'create_account',
  'create_category',
  'create_category_group',
  'create_payee',
  'create_rule',
  'create_split_transaction',
  'create_transaction',
  'create_transactions',
  'create_transfer',
]);

/** For when syncing is what is broken, so it cannot wait for a sync. */
const REPAIRS = new Set(['repair_sync']);

/** Where a worker is told how long its call had already waited. */
export const WAITED_META = 'actual-budget-mcp/waited-ms';

type Reply = { content: Array<{ type: string; text: string }>; isError?: boolean };

interface CallContext {
  mcpReq?: { signal?: AbortSignal; _meta?: Record<string, unknown> };
}

const refused = (why: string): Reply => ({
  content: [{ type: 'text', text: `Error: Nothing was done. ${why}` }],
  isError: true,
});
const AGAIN = 'You can call it again.';

/** One at a time, so that no write reads what another is half way through. */
const inTurn = makeQueue();

/** Resolves when `work` does, or with `instead` when the time runs out first. */
export async function within<T, U>(ms: number, work: Promise<T>, instead: U): Promise<T | U> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<U>((resolve) => {
        timer = setTimeout(() => resolve(instead), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Run a write in its turn, on a fresh copy, or say that it was not run. */
export async function runFresh(
  tool: string,
  context: CallContext | undefined,
  write: () => Promise<Reply>,
): Promise<Reply> {
  const waited = Number(context?.mcpReq?._meta?.[WAITED_META]) || 0;
  const arrived = Date.now() - waited;
  const startBy = arrived + START_BY_MS;
  const signal = context?.mcpReq?.signal;

  try {
    const open = ensureConnection().then(() => true);
    // Still awaited by whoever asks next, and answered there.
    open.catch(() => undefined);
    if ((await within(startBy - Date.now(), open, false)) === false) {
      return refused(`The budget is still opening. ${AGAIN}`);
    }
  } catch (error) {
    return { content: [{ type: 'text', text: `Error: ${describeError(error)}` }], isError: true };
  }

  let state: 'waiting' | 'started' | 'left' = 'waiting';
  const turn = inTurn(async (): Promise<Reply | undefined> => {
    if (state === 'left') return undefined;
    state = 'started';
    // The client gave up on it, and has told the model so.
    if (signal?.aborted) return refused('The call was cancelled before it started.');

    let pull: SyncOutcome = { ok: true };
    if (!syncedSince(arrived)) {
      pull = await pullFresh(Math.min(PULL_WAIT_MS, startBy - Date.now()));
    }
    if (!pull.ok && !ADDS_ONLY.has(tool)) {
      const reason = describeError(pull.error, { omitUncertainWriteCaution: true }).trim();
      return refused(
        'This changes what is already in the budget, and the changes made elsewhere could not ' +
          `be read from the Actual server first. ${AGAIN}${reason === '' ? '' : ` Reason: ${reason}`}`,
      );
    }
    if (signal?.aborted) return refused('The call was cancelled before it started.');
    if (Date.now() > startBy) {
      return refused(`The Actual server took too long to answer. ${AGAIN}`);
    }

    const scope = currentSyncScope();
    if (scope) {
      scope.pulled = pull;
      scope.arrived = arrived;
    }
    return await write();
  });

  const late = new Promise<Reply>((resolve) => {
    const timer = setTimeout(() => {
      if (state !== 'waiting') return;
      state = 'left';
      resolve(refused(`Another change was still being made. ${AGAIN}`));
    }, Math.max(0, startBy - Date.now()));
    const stop = () => clearTimeout(timer);
    turn.then(stop, stop);
  });
  return (await Promise.race([turn, late])) ?? (await late);
}

/** Wrap the write tools. `readOnlyHint` marks the ones that are not. */
export function withFreshWrites<T extends McpServerLike>(server: T): T {
  const wrapped = Object.create(server) as T;
  const originalTool = server.tool.bind(server) as (...args: unknown[]) => unknown;
  (wrapped as { tool: unknown }).tool = (...args: unknown[]) => {
    const name = String(args[0]);
    const annotations = args.find(
      (a): a is { readOnlyHint?: boolean } =>
        typeof a === 'object' && a !== null && 'readOnlyHint' in a,
    );
    if (annotations?.readOnlyHint === true || REPAIRS.has(name)) return originalTool(...args);

    const handler = args[args.length - 1] as (...a: unknown[]) => Promise<Reply>;
    return originalTool(...args.slice(0, -1), (...a: unknown[]) =>
      runFresh(name, a[a.length - 1] as CallContext | undefined, () => handler(...a)),
    );
  };
  return wrapped;
}
