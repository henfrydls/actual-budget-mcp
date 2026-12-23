import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const init = vi.fn();
const downloadBudget = vi.fn();
const sync = vi.fn();

vi.mock('@actual-app/api', () => ({
  default: {},
  init: (...a: unknown[]) => init(...a),
  downloadBudget: (...a: unknown[]) => downloadBudget(...a),
  sync: (...a: unknown[]) => sync(...a),
  getBudgetMonths: vi.fn().mockResolvedValue(['2026-01']),
  shutdown: vi.fn().mockResolvedValue(undefined),
  utils: {
    amountToInteger: (a: number) => Math.round(a * 100),
    integerToAmount: (c: number) => c / 100,
  },
}));

/** Made up, in the shape the Actual server gives them. */
const KEY = `actual_${'Zz09_-x'.repeat(6)}k`;

const coded = (message: string, code: string) => Object.assign(new Error(message), { code });
const OPENING = 'We had an unknown problem opening "budget-1".';

/**
 * An Actual API key in ACTUAL_SESSION_TOKEN (#325).
 *
 * The answers below are the ones a disposable 26.12 server and a 26.11 one
 * gave. Neither says enough to name a single cause, so the messages do not.
 */
describe('an Actual API key', () => {
  const env = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    init.mockReset().mockResolvedValue({ send: vi.fn() });
    downloadBudget.mockReset().mockResolvedValue(undefined);
    sync.mockReset().mockResolvedValue(undefined);
    process.env.ACTUAL_SERVER_URL = 'http://localhost:5006';
    process.env.ACTUAL_BUDGET_ID = 'budget-1';
    process.env.ACTUAL_DATA_DIR = '/tmp/actual-mcp-api-key-test';
    delete process.env.ACTUAL_PASSWORD;
    process.env.ACTUAL_SESSION_TOKEN = KEY;
  });

  afterEach(() => {
    process.env = { ...env };
    vi.restoreAllMocks();
  });

  const connectError = async (): Promise<string> => {
    const { ensureConnection } = await import('../../connection.js');
    return ensureConnection().then(
      () => 'connected',
      (error: Error) => error.message,
    );
  };

  it('has the shape the server checks for', () => {
    expect(KEY).toMatch(/^actual_[A-Za-z0-9_-]{43}$/);
  });

  it('names both reasons for a refused key and picks neither', async () => {
    init.mockRejectedValue(coded('invalid or expired session token', 'token-expired'));
    const text = await connectError();

    expect(text).toContain('revoked');
    expect(text).toContain('older than Actual 26.12');
    expect(text).not.toContain('ACTUAL_PASSWORD');
  });

  it('says a budget it cannot find may be one the key has no access to', async () => {
    downloadBudget.mockRejectedValue(new Error('Budget "budget-1" not found.'));
    const text = await connectError();

    expect(text).toContain('not on the server');
    expect(text).toContain('no access');
  });

  it('says where a key goes when it is in ACTUAL_PASSWORD, without printing it', async () => {
    delete process.env.ACTUAL_SESSION_TOKEN;
    process.env.ACTUAL_PASSWORD = KEY;
    init.mockRejectedValue(coded('Authentication failed: invalid-password', 'invalid-password'));
    const text = await connectError();

    expect(text).toContain('ACTUAL_SESSION_TOKEN');
    expect(text).not.toContain('reset your password');
    expect(text).not.toContain(KEY);
  });

  it('leaves the wrong password message alone for a password', async () => {
    delete process.env.ACTUAL_SESSION_TOKEN;
    process.env.ACTUAL_PASSWORD = 'secret';
    init.mockRejectedValue(coded('Authentication failed: invalid-password', 'invalid-password'));

    expect(await connectError()).toContain('wrong password');
  });

  describe('once the budget is open', () => {
    it('gets a sync through after the engine dropped the session', async () => {
      sync.mockRejectedValueOnce(coded(OPENING, 'token-expired'));
      const { syncNow } = await import('../../utils/sync-clock.js');

      expect(await syncNow()).toMatchObject({ ok: true, reauthenticated: true });
      expect(init.mock.calls[0][0]).toMatchObject({ sessionToken: KEY });
    });

    it('says a refused key was refused, on writes and on reads, and stops there', async () => {
      sync.mockRejectedValue(coded(OPENING, 'token-expired'));
      init.mockRejectedValue(coded('invalid or expired session token', 'token-expired'));
      const { syncNow, withSyncScope, lastFailedSync } = await import('../../utils/sync-clock.js');
      const { syncFailureNotice } = await import('../../utils/write-notice.js');
      const { stalenessNotice } = await import('../../utils/read-sync.js');

      const { scope } = await withSyncScope(async () => syncNow());
      expect(syncFailureNotice(scope)).toContain('did not accept the API key');
      expect(stalenessNotice({ current: false, failure: lastFailedSync()?.error })).toContain(
        'did not accept the API key',
      );

      for (let i = 0; i < 5; i++) await syncNow();
      expect(init).toHaveBeenCalledOnce();
    });

    it('explains a key revoked while the server was running', async () => {
      const { describeError } = await import('../../utils/errors.js');
      const text = describeError(coded(OPENING, 'unauthorized'));

      expect(text).toMatch(/^The Actual server no longer accepts the API key/);
      expect(text).toContain('may have been revoked');
      expect(text).not.toContain('password');
    });

    it('keeps the old advice for a session token', async () => {
      process.env.ACTUAL_SESSION_TOKEN = 'tok-abc';
      const { describeError } = await import('../../utils/errors.js');

      expect(describeError(coded(OPENING, 'token-expired'))).toContain('generate a new token');
      expect(describeError(coded(OPENING, 'unauthorized'))).toContain('session token may have');
    });

    it('says a bank sync refusal is about the key, and only with a key', async () => {
      init.mockResolvedValue({
        send: async () => ({ errors: [{ accountId: 'a', message: 'permission-denied' }] }),
      });
      const { ensureConnection } = await import('../../connection.js');
      const { syncEachAccount } = await import('../../utils/bank-sync-report.js');
      await ensureConnection();
      const accounts = [{ id: 'a', name: 'Checking', source: 'goCardless' }];

      const [withKey] = await syncEachAccount(accounts);
      expect(withKey.error).toContain('Allow bank sync using shared connections');

      process.env.ACTUAL_SESSION_TOKEN = 'tok-abc';
      const [withToken] = await syncEachAccount(accounts);
      expect(withToken.error).toBe('permission-denied');
    });
  });

  describe('never printed', () => {
    it('in an error, whatever quoted it', async () => {
      const { describeError } = await import('../../utils/errors.js');

      expect(describeError(new Error(`bad header ${KEY}, sorry`))).toBe(
        'bad header actual_***, sorry',
      );
    });

    it('in what the engine logs, where a failed request prints its body', async () => {
      const { sendConsoleToStderr } = await import('../../utils/console-to-stderr.js');
      const printed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const restore = sendConsoleToStderr();
      try {
        console.log(`API call failed\nData: {"token":"${KEY}"}`);
      } finally {
        restore();
      }

      expect(printed.mock.calls[0][0]).toContain('"token":"actual_***"');
    });

    it('but an ordinary name with the same prefix is left as it is', async () => {
      const { withoutCredentials } = await import('../../utils/redact.js');

      expect(withoutCredentials('actual_budget_backup')).toBe('actual_budget_backup');
    });
  });
});
