import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * The connection test signs in with what the server would (#349).
 *
 * It had a sign-in of its own that only knew the password, so with a session
 * token or an API key it tested something the server never does.
 */
vi.mock('dotenv', () => ({ config: () => ({}) }));
vi.mock('../utils/http-timeout.js', () => ({}));
vi.mock('@actual-app/api', () => ({
  default: {},
  init: vi.fn(),
  getBudgets: vi.fn(),
  getServerVersion: vi.fn(),
  downloadBudget: vi.fn(),
  getBudgetMonths: vi.fn().mockResolvedValue([]),
  getAccounts: vi.fn().mockResolvedValue([]),
  getCategoryGroups: vi.fn().mockResolvedValue([]),
  getBudgetMonth: vi.fn().mockResolvedValue({ toBudget: 0, totalIncome: 0, totalSpent: 0 }),
  sync: vi.fn().mockResolvedValue(undefined),
  shutdown: vi.fn().mockResolvedValue(undefined),
  utils: { integerToAmount: (c: number) => c / 100 },
}));

const KEY = `actual_${'k'.repeat(43)}`;
const TOKEN = 'invented-session-token';
const PASSWORD = 'invented-password';
const NAMES = [
  'ACTUAL_SERVER_URL',
  'ACTUAL_BUDGET_ID',
  'ACTUAL_BUDGET_IDS',
  'ACTUAL_PASSWORD',
  'ACTUAL_SESSION_TOKEN',
  'ACTUAL_DATA_DIR',
];

let api: typeof import('@actual-app/api');
let dir: string;

async function run(env: Record<string, string>): Promise<{ exit: number; said: string }> {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const lines: string[] = [];
  const record = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
  const spies = [
    vi.spyOn(console, 'log').mockImplementation(record),
    vi.spyOn(console, 'error').mockImplementation(record),
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw Object.assign(new Error('exit'), { exit: code ?? 0 });
    }) as never),
  ];
  let exit = 0;
  try {
    const { testConnection } = await import('../test-connection.js');
    await testConnection();
  } catch (error) {
    if ((error as { exit?: number }).exit === undefined) throw error;
    exit = (error as { exit: number }).exit;
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  const said = lines.join('\n');
  for (const secret of [KEY, TOKEN, PASSWORD]) expect(said).not.toContain(secret);
  return { exit, said };
}

const signedInWith = () => {
  const { password, sessionToken } = vi.mocked(api.init).mock.calls[0][0] as Record<string, string>;
  return { password, sessionToken };
};

describe('the credential of the connection test (#349)', () => {
  beforeEach(async () => {
    vi.resetModules();
    api = await import('@actual-app/api');
    vi.mocked(api.init).mockReset().mockResolvedValue({ send: vi.fn() } as never);
    vi.mocked(api.downloadBudget).mockReset().mockResolvedValue(undefined);
    vi.mocked(api.getServerVersion).mockReset().mockResolvedValue({ version: '26.12.0' } as never);
    vi.mocked(api.getBudgets)
      .mockReset()
      .mockResolvedValue([{ name: 'ZZ Budget', cloudFileId: 'file-1' }] as never);
    dir = mkdtempSync(join(tmpdir(), 'connection-test-'));
    for (const name of NAMES) vi.stubEnv(name, '');
    vi.stubEnv('ACTUAL_SERVER_URL', 'http://127.0.0.1:5006');
    vi.stubEnv('ACTUAL_BUDGET_ID', 'budget-1');
    vi.stubEnv('ACTUAL_DATA_DIR', dir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['a password', { ACTUAL_PASSWORD: PASSWORD }, { password: PASSWORD }, /Credential: ACTUAL_PASSWORD$/m],
    [
      'a session token',
      { ACTUAL_SESSION_TOKEN: TOKEN },
      { sessionToken: TOKEN },
      /Credential: ACTUAL_SESSION_TOKEN \(session token\)$/m,
    ],
    [
      'an API key',
      { ACTUAL_SESSION_TOKEN: KEY },
      { sessionToken: KEY },
      /Credential: ACTUAL_SESSION_TOKEN \(API key\)$/m,
    ],
    [
      'a token and a password',
      { ACTUAL_SESSION_TOKEN: TOKEN, ACTUAL_PASSWORD: PASSWORD },
      { sessionToken: TOKEN },
      /ACTUAL_SESSION_TOKEN \(session token\)\. ACTUAL_PASSWORD is set too, and is not used$/m,
    ],
    [
      'a token field the client never filled in',
      { ACTUAL_SESSION_TOKEN: '${user_config.session_token}', ACTUAL_PASSWORD: PASSWORD },
      { password: PASSWORD },
      /Credential: ACTUAL_PASSWORD$/m,
    ],
  ])('with %s', async (_name, env, credential, line) => {
    const { exit, said } = await run(env);

    expect(exit).toBe(0);
    expect(signedInWith()).toEqual({ password: undefined, sessionToken: undefined, ...credential });
    expect(said).toMatch(line);
    expect(said).toContain('All tests passed');
  });

  it('shows the budgets before a wrong budget id fails', async () => {
    vi.mocked(api.downloadBudget).mockRejectedValue(new Error('Budget "budget-1" not found'));

    const { exit, said } = await run({ ACTUAL_SESSION_TOKEN: KEY });

    expect(exit).toBe(1);
    expect(said).toContain('ZZ Budget | ID: file-1');
    expect(said).toMatch(/was not found with the API key in ACTUAL_SESSION_TOKEN/);
  });

  it('goes on to the download when the list of budgets cannot be read', async () => {
    vi.mocked(api.getBudgets).mockRejectedValue(new Error('nope'));

    const { exit, said } = await run({ ACTUAL_PASSWORD: PASSWORD });

    expect(exit).toBe(0);
    expect(said).toContain('did not give the list');
  });

  it('names the token, not the password, when the budget is refused', async () => {
    vi.mocked(api.downloadBudget).mockRejectedValue(new Error('unauthorized'));

    for (const password of ['', PASSWORD]) {
      const { exit, said } = await run({
        ACTUAL_SESSION_TOKEN: TOKEN,
        ACTUAL_PASSWORD: password,
      });
      expect(exit).toBe(1);
      expect(said).toMatch(/took the session token in ACTUAL_SESSION_TOKEN and then refused/);
      expect(said).not.toMatch(/ACTUAL_PASSWORD (may be|is not set)/);
    }
  });

  it('says a credential is missing, and not that the server is down', async () => {
    // What the library throws when a server that wants a password gets none.
    vi.mocked(api.downloadBudget).mockRejectedValue(
      Object.assign(new Error('network-failure'), { code: 'network-failure' }),
    );

    const missing = await run({});
    expect(missing.said).toMatch(/Credential: none/);
    expect(missing.said).toMatch(/ACTUAL_PASSWORD is not set, and neither is ACTUAL_SESSION_TOKEN/);
    expect(missing.said).not.toMatch(/Nothing answered/);

    vi.mocked(api.getServerVersion).mockRejectedValue(new Error('down'));
    expect((await run({})).said).toMatch(/Nothing answered/);
  });

  it('says the server is down when it stops answering after the sign-in', async () => {
    vi.mocked(api.downloadBudget).mockRejectedValue(
      Object.assign(new Error('network-failure'), { code: 'network-failure' }),
    );

    for (const [token, password] of [[TOKEN, ''], ['', PASSWORD]]) {
      const { exit, said } = await run({
        ACTUAL_SESSION_TOKEN: token,
        ACTUAL_PASSWORD: password,
      });
      expect(exit).toBe(1);
      expect(said).toMatch(/Nothing answered/);
      expect(said).not.toMatch(/ACTUAL_PASSWORD is not set/);
    }
  });

  it('tries every budget, and fails when one of them does', async () => {
    const list = { ACTUAL_BUDGET_ID: '', ACTUAL_BUDGET_IDS: 'one, two', ACTUAL_PASSWORD: PASSWORD };
    const asked = () => vi.mocked(api.downloadBudget).mock.calls.map(([id]) => id);
    const good = await run(list);
    expect(good.exit).toBe(0);
    expect(asked()).toEqual(['one', 'two']);
    expect(good.said.match(/All tests passed/g)).toHaveLength(1);
    const dirs = vi.mocked(api.init).mock.calls.map(([config]) => config?.dataDir);
    expect(dirs).toEqual([join(dir, 'budgets', 'one'), join(dir, 'budgets', 'two')]);

    vi.stubEnv('ACTUAL_DATA_DIR', dir);
    vi.mocked(api.downloadBudget).mockReset().mockRejectedValueOnce(new Error('broken'));
    const bad = await run({ ...list, ACTUAL_DATA_DIR: dir });
    expect(bad.exit).toBe(1);
    expect(asked()).toEqual(['one', 'two']);
    expect(bad.said).not.toContain('All tests passed');
  });

  it('ignores the spaces around the address and the id', async () => {
    const { exit } = await run({
      ACTUAL_SERVER_URL: ' http://127.0.0.1:5006 ',
      ACTUAL_BUDGET_ID: 'budget-1 ',
      ACTUAL_PASSWORD: PASSWORD,
    });
    expect(exit).toBe(0);
    expect(vi.mocked(api.downloadBudget).mock.calls[0][0]).toBe('budget-1');
    expect(vi.mocked(api.init).mock.calls[0][0]).toMatchObject({
      serverURL: 'http://127.0.0.1:5006',
    });
  });
});
