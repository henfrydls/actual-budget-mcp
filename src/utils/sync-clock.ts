import { AsyncLocalStorage } from 'node:async_hooks';
import * as api from '@actual-app/api';
import { refreshBudgetDecimalPlaces } from './currency.js';
import { reauthenticate, type Reauthentication } from '../connection.js';
import { API_KEY_REFUSED, usesApiKey } from './api-key.js';
import { alreadyDescribed } from './errors.js';

/**
 * When this process last managed to sync, in one place (#126).
 *
 * The staleness notice a read carries is built from this timestamp, so it is
 * only true if **every** successful sync updates it. An earlier version kept
 * the timestamp inside the read path, which meant the initial download and the
 * pulls writes do before their checks did not count: a process that had synced
 * a second ago as part of a write could still tell the reader its figures were
 * from twenty minutes ago. The answer was not to add a second counter but to
 * have one, here, and route every sync through `syncNow`.
 *
 * The failure is recorded too, for two reasons. A server that is down was
 * costing every read the full wait, one after another, because nothing
 * remembered that the last attempt had just failed. And the reason it gave is
 * worth repeating to the reader: `unauthorized` and `out-of-sync` need
 * different things done about them, and "could not refresh" sounds like
 * neither.
 */

let lastGood: number | undefined;
/** When the last sync that worked began: what it is sure to have brought is older. */
let lastGoodStart: number | undefined;
/** The sync the engine is running now. Another one asked for meanwhile joins it. */
let running: { startedAt: number; done: Promise<unknown> } | undefined;
let lastTrouble: { at: number; error: unknown } | undefined;

/** Record a sync that worked, which also clears any recorded failure. */
export function markGoodSync(at: number = Date.now()): void {
  lastGood = at;
  lastTrouble = undefined;
}

/** Record a sync that did not work, with whatever it threw. */
export function markFailedSync(error: unknown, at: number = Date.now()): void {
  lastTrouble = { at, error };
}

export function lastGoodSync(): number | undefined {
  return lastGood;
}

export function lastFailedSync(): { at: number; error: unknown } | undefined {
  return lastTrouble;
}

/** Whether a sync that began at this time or later has finished, and worked. */
export function syncedSince(at: number): boolean {
  return lastGoodStart !== undefined && lastGoodStart >= at;
}

/** For tests: forget everything, as if the process had just started. */
export function resetSyncClock(): void {
  lastGood = undefined;
  lastGoodStart = undefined;
  running = undefined;
  lastTrouble = undefined;
}

/** What a sync did, for the caller that has to say something about it. */
export interface SyncOutcome {
  /** Whether the budget and the server are in step. */
  ok: boolean;
  /** What went wrong, when it did not. */
  error?: unknown;
  /** Whether it took signing in again to get there, which is worth saying. */
  reauthenticated?: boolean;
  /** Why signing in again did not happen or did not work. */
  recovery?: Reauthentication;
  /** It had not finished when the wait ended, and it goes on. */
  unfinished?: boolean;
}

/**
 * What the syncs of **one** tool call did, for that call's reply alone.
 *
 * The notice a write carries was first read off the process-wide clock, and
 * that clock cannot say whose failure it is holding. Measured: a
 * `create_transaction` that refused a duplicate and wrote nothing still
 * answered "it did not reach the Actual server... Do not repeat the call",
 * because an earlier call's sync had failed. Two calls in flight at once gave
 * the same thing the other way round.
 *
 * So the question the notice asks is narrower than the clock can answer:
 * *this* call, and only the sync it ran **after writing**. The pull a write
 * does before its duplicate check is not that sync, and a call that refused
 * everything never reaches one, which is why both now say nothing.
 *
 * `AsyncLocalStorage` carries it: the store follows the handler through its
 * awaits, including across `queueTransactionWrite`, since the continuation is
 * scheduled inside the handler's own context.
 */
export interface SyncScope {
  /** When the call arrived, which decides how long its push can be waited for. */
  arrived?: number;
  /** Whether it pushed, which a call that ended up writing nothing does not. */
  pushed?: boolean;
  /** What the sync before the write did. */
  pulled?: SyncOutcome;
  /** Whether the push was still going on when the wait for it ended. */
  unfinished?: boolean;
  /** The push after a write that failed, if one did. */
  failure?: unknown;
  /** Whether that push had to sign in again first. */
  reauthenticated?: boolean;
  /** Why signing in again did not happen or did not work. */
  recovery?: Reauthentication;
}

const scopes = new AsyncLocalStorage<SyncScope>();

/** Run a tool call with a scope of its own, and hand the scope back with it. */
export async function withSyncScope<T>(
  run: () => Promise<T>,
): Promise<{ result: T; scope: SyncScope }> {
  const scope: SyncScope = {};
  const result = await scopes.run(scope, run);
  return { result, scope };
}

/** What this call's own post-write sync did, if it ran one. */
export function currentSyncScope(): SyncScope | undefined {
  return scopes.getStore();
}

async function attempt(): Promise<SyncOutcome> {
  const startedAt = running?.startedAt ?? Date.now();
  const done = api.sync();
  const mine = { startedAt, done };
  running = mine;
  try {
    await done;
  } catch (error) {
    markFailedSync(error);
    return { ok: false, error };
  } finally {
    if (running === mine) running = undefined;
  }
  markGoodSync();
  lastGoodStart = Math.max(lastGoodStart ?? 0, startedAt);

  // The budget currency, re-read here for the same reason the clock is kept
  // here: this is the one place every sync passes through. It decides how
  // every amount is shown (#141), and a sync is where a currency changed in
  // the app arrives.
  //
  // Tying it to the read path instead was not enough. A write syncs before
  // its own checks, which marks the clock fresh, so the next read answers
  // from the TTL and never refreshes: on a server left running, a write could
  // keep the figure from the morning indefinitely. It reads both preference
  // stores and keeps the count it already had when neither answers, so a
  // budget whose preferences cannot be read goes on converting as it was.
  //
  // Caught here as well, rather than trusted: this runs after the sync has
  // already succeeded, and a throw from it would turn a sync that worked into
  // one that failed.
  try {
    await refreshBudgetDecimalPlaces();
  } catch {
    // The count that was already there is the better answer than none.
  }
  return { ok: true };
}

/**
 * `api.sync()`, with the clock kept, and one attempt at signing in again.
 *
 * Every sync in this server goes through here rather than calling the API
 * directly, which is what makes "when did this last sync" answerable at all.
 *
 * **It does not throw.** That is the point of it, and it is what stopped a
 * failed sync after a write being reported as a failed write (#162). Measured
 * against a disposable server with the session expired: `create_payee`
 * answered `isError: true` with a paragraph about restarting, and the payee
 * was in the budget. A caller reading "Error" tries again, and trying again
 * is what duplicates.
 *
 * The inventory that made this safe: no sync in this server runs before a
 * write in a way that stops it. Every one in a write tool runs after the
 * write, to push; the three that run before anything is written all go
 * through `pullBeforeReading`, which has caught and warned since #88 because
 * the check it guards still sees everything this process wrote; the read path
 * catches to build its staleness notice; and `verifyFailedWrite` does not
 * sync at all.
 *
 * Signing in again is tried for one error and one only. `token-expired` is a
 * code on the error, not a sentence to match, which is what makes this safe
 * to hang a recovery on.
 *
 * `pulling` marks the syncs that run **before** anything is written, so the
 * reply does not describe one of those as a write that stayed here: see
 * `SyncScope`, which is where the answer to "did this call reach the server"
 * is kept.
 */
export async function syncNow(
  options: { pulling?: boolean; waitMs?: number } = {},
): Promise<SyncOutcome> {
  const arrived = scopes.getStore()?.arrived;
  const left = arrived === undefined ? PUSH_WAIT_MS : arrived + ANSWER_BY_MS - Date.now();
  const outcome = await waitAtMost(
    options.waitMs ?? Math.max(1_000, Math.min(PUSH_WAIT_MS, left)),
    signInAndSync(),
  );
  if (options.pulling !== true) record(outcome);
  return outcome;
}

/**
 * How long a sync is waited for, in milliseconds.
 *
 * A server that took the connection and did not answer held a write for longer
 * than the minute an MCP client waits. The model was told that it failed, called
 * again, and a delta was applied twice. The sync goes on after this.
 */
const PUSH_WAIT_MS = 20_000;

/** When a write has to have answered, counted from its arrival. */
const ANSWER_BY_MS = 55_000;

async function waitAtMost(ms: number, sync: Promise<SyncOutcome>): Promise<SyncOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<SyncOutcome>((resolve) => {
    timer = setTimeout(() => {
      const error = new Error(
        `the Actual server did not answer within ${Math.round(ms / 1000)} seconds`,
      );
      // A sync that finishes later clears this.
      markFailedSync(error);
      resolve({ ok: false, error, unfinished: true });
    }, ms);
  });
  try {
    return await Promise.race([sync, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Bring the server's changes, from now and not from a sync already under way.
 *
 * One that began earlier may have asked before the change was there, and the
 * engine answers a second request with the one it is running.
 */
export async function pullFresh(waitMs: number): Promise<SyncOutcome> {
  const before = running?.done;
  return await waitAtMost(
    waitMs,
    (async () => {
      await before?.catch(() => undefined);
      return await signInAndSync();
    })(),
  );
}

async function signInAndSync(): Promise<SyncOutcome> {
  const first = await attempt();
  if (first.ok) return first;

  const code = (first.error as { code?: unknown } | undefined)?.code;
  if (code !== 'token-expired') return first;

  const recovery = await reauthenticate();
  if (recovery.outcome === 'refused' && usesApiKey()) {
    // The refusal is the news, not the lost session that led to it, and it is
    // recorded so that the reads that follow say it too (#325).
    const error = alreadyDescribed(API_KEY_REFUSED);
    markFailedSync(error);
    return { ok: false, error, recovery };
  }
  if (recovery.outcome !== 'signed-in') return { ...first, recovery };

  const second = await attempt();
  return { ...second, reauthenticated: true };
}

/**
 * Keep the latest push in this call's scope, successes included.
 *
 * The latest and not the first: a sync pushes everything still pending, so a
 * second one that worked did send what the first one left behind, and a reply
 * saying otherwise would send the caller looking for a write that is already
 * on the server.
 */
function record(outcome: SyncOutcome): void {
  const scope = scopes.getStore();
  if (scope === undefined) return;
  scope.pushed = true;
  scope.failure = outcome.ok ? undefined : outcome.error;
  scope.unfinished = outcome.unfinished === true;
  scope.recovery = outcome.recovery;
  scope.reauthenticated = outcome.reauthenticated === true;
}
