import { format } from 'node:util';
import { redactSecrets, withoutCredentials } from './redact.js';

/**
 * The same arguments, or one clean line when a credential was in them.
 *
 * The engine prints the body of a request that failed, password included,
 * and hands over `Error` objects whose message can quote a token. So what is
 * checked is the text the console would print, whatever the arguments were.
 */
function clean(args: unknown[]): unknown[] {
  const text = format(...args);
  const cleaned = redactSecrets(withoutCredentials(text));
  return cleaned === text ? args : [cleaned];
}

type Printer = (...args: unknown[]) => void;

/**
 * Print where the console normally does, with the credentials taken out.
 *
 * For a run whose output is read by a person, `--verify` and the connection
 * test: that output is what gets pasted into an issue. `console.error` is
 * included, since the terminal shows both streams together.
 */
export function cleanConsole(
  original: Record<'log' | 'info' | 'warn' | 'error', Printer> = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
  },
): void {
  console.log = (...args: unknown[]) => original.log(...clean(args));
  console.info = (...args: unknown[]) => original.info(...clean(args));
  console.warn = (...args: unknown[]) => original.warn(...clean(args));
  console.error = (...args: unknown[]) => original.error(...clean(args));
}

/**
 * The engine's console, kept off stdout.
 *
 * `@actual-app/api` prints as it works: `[Breadcrumb]`, `Syncing since ...`,
 * `Got messages from server N`. It prints them with `console.log`, and on
 * stdio stdout is the protocol, so one of those lines in the middle of a
 * JSON-RPC frame is a client that stops understanding this server. The
 * engine has no setting for it, so the console is what gets moved.
 *
 * `console.error` is left alone: stderr is where all of this is going, and
 * wrapping it would only add a frame to every line.
 *
 * A worker keeps this (#229). It is this same entry point, run as a child
 * with its stdout spoken for by the protocol, and the front end reads its
 * stderr, prefixes each line with the budget it came from and takes any
 * credentials out of it on the way (#275).
 *
 * The restore is for `--verify`, which is a person at a terminal rather than
 * a client: there, what it prints is the output, and it belongs on stdout.
 * It gives back the streams and keeps the cleaning.
 */
export function sendConsoleToStderr(): () => void {
  const original = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
  };

  // Through `console.error` rather than `process.stderr.write`, so that
  // formatting, inspection of objects and anything a host has installed on
  // the console are the engine's own and not reimplemented here.
  console.log = (...args: unknown[]) => console.error(...clean(args));
  console.info = (...args: unknown[]) => console.error(...clean(args));
  console.warn = (...args: unknown[]) => console.error(...clean(args));

  return () => cleanConsole(original);
}
