import { describe, it, expect, afterEach } from 'vitest';
import { format } from 'node:util';
import { sendConsoleToStderr } from '../console-to-stderr.js';

/**
 * Where the engine's own printing goes (#229).
 *
 * On stdio, stdout is the protocol: a `[Breadcrumb]` line in the middle of a
 * JSON-RPC frame is a client that stops understanding this server. The
 * engine prints with `console.log` and has no setting for it, so the console
 * is what moves. A worker is this same entry point, so a worker keeps it.
 */
describe('the engine’s console', () => {
  const real = { log: console.log, info: console.info, warn: console.warn, error: console.error };

  afterEach(() => {
    Object.assign(console, real);
  });

  /** What was printed where, with the console as the code under test sees it. */
  function capture(run: () => void): { out: unknown[][]; err: unknown[][] } {
    const out: unknown[][] = [];
    const err: unknown[][] = [];
    const realLog = console.log;
    const realError = console.error;
    console.log = (...args: unknown[]) => out.push(args);
    console.error = (...args: unknown[]) => err.push(args);
    try {
      sendConsoleToStderr();
      run();
      return { out, err };
    } finally {
      console.log = realLog;
      console.error = realError;
    }
  }

  it('sends log, info and warn to stderr and nothing to stdout', () => {
    const { out, err } = capture(() => {
      console.log('[Breadcrumb]', { message: 'Closing budget' });
      console.info('Syncing since 1970-01-01');
      console.warn('Got messages from server 0');
    });

    expect(out).toEqual([]);
    expect(err).toEqual([
      ['[Breadcrumb]', { message: 'Closing budget' }],
      ['Syncing since 1970-01-01'],
      ['Got messages from server 0'],
    ]);
  });

  describe('with a credential in what it prints', () => {
    const env = { ...process.env };
    afterEach(() => {
      process.env = { ...env };
    });

    /** What the engine prints when a sign-in is answered with an error. */
    const body = (data: object) =>
      `API call failed: http://localhost:5006/account/login\nData: ${JSON.stringify(data, null, 2)}`;
    const printed = (run: () => void) => capture(run).err.map((args) => format(...args)).join('\n');

    it.each([
      ['a plain password', 'ACTUAL_PASSWORD', 'plainPassw0rd'],
      ['a password with quotes and a backslash', 'ACTUAL_PASSWORD', 'pa"ss\\wo\'rd9'],
      ['a session token', 'ACTUAL_SESSION_TOKEN', 'tok-abcdef123'],
      ['an encryption password', 'ACTUAL_ENCRYPTION_PASSWORD', 'enc"rypted'],
    ])('takes out %s', (_name, variable, value) => {
      process.env[variable] = value;
      const text = printed(() => console.log(body({ secret: value, loginMethod: 'password' })));

      expect(text).toContain('"secret": "***"');
      expect(text).toContain('"loginMethod": "password"');
    });

    it('takes a token out of an Error object too', () => {
      process.env.ACTUAL_SESSION_TOKEN = 'tok-abc\ndef123';
      const text = printed(() =>
        console.log(new TypeError('Headers.append: "tok-abc\ndef123" is an invalid header value.')),
      );

      expect(text).toContain('Headers.append: "***" is an invalid header value.');
      expect(text).not.toContain('def123');
    });
  });

  it('leaves console.error alone', () => {
    const realError = console.error;
    sendConsoleToStderr();

    expect(console.error).toBe(realError);
  });

  it('gives the streams back clean, which is what --verify prints through', () => {
    const real = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    const env = { ...process.env };
    const printed: Record<string, string> = {};
    const methods = ['log', 'info', 'warn', 'error'] as const;
    for (const method of methods) {
      console[method] = (...args: unknown[]) => {
        printed[method] = format(...args);
      };
    }
    try {
      process.env.ACTUAL_PASSWORD = 'plainPassw0rd';
      sendConsoleToStderr()();
      for (const method of methods) console[method](`${method}: plainPassw0rd`);
    } finally {
      Object.assign(console, real);
      process.env = env;
    }

    expect(printed).toEqual({
      log: 'log: ***',
      info: 'info: ***',
      warn: 'warn: ***',
      error: 'error: ***',
    });
  });
});
