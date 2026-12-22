import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import * as api from '@actual-app/api';

vi.mock('../../../connection.js', () => ({
  ensureConnection: vi.fn().mockResolvedValue(undefined),
}));

import { getAccountsReport } from '../../read/list-accounts.js';
import { formatDate } from '../../../utils/dates.js';

const skip = process.env.SKIP_ACTUAL_INTEGRATION === '1';

/**
 * #299, through a real link and real syncs.
 *
 * `balance_current` is written by the engine and by nothing in this
 * repository, so a stub would only repeat what this file believes about it.
 * The engine runs here for real, against a server that answers what
 * sync-server answers for a SimpleFIN account.
 */
describe.skipIf(skip)('list_accounts shows the balance the bank reported (#299)', () => {
  let server: http.Server;
  let dataDir = '';
  let id = '';
  let bankSays: number | null = 123456;
  let internal: { send: (name: string, args?: unknown) => Promise<unknown> };

  const sync = () => internal.send('accounts-bank-sync', { ids: [id] });

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        const data =
          req.url === '/account/login'
            ? { token: 'test' }
            : req.url === '/simplefin/transactions'
              ? {
                  balances: [],
                  startingBalance: bankSays,
                  transactions: { all: [], booked: [], pending: [] },
                }
              : {};
        res.end(JSON.stringify({ status: 'ok', data }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actual-mcp-bank-balance-'));
    internal = (await api.init({
      dataDir,
      serverURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      password: 'test',
    })) as never;
    await api.runImport('bank-balance', async () => {
      await api.createAccount({ name: 'Plain' } as never, 100);
    });
    await internal.send('simplefin-accounts-link', {
      externalAccount: { account_id: 'x', name: 'Linked', institution: 'Bank', orgId: 'bank' },
    });
    id = (await api.getAccounts()).find((a) => a.name === 'Linked')!.id;
  }, 60_000);

  afterAll(async () => {
    await api.shutdown().catch(() => undefined);
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('says nothing before the bank has reported one', async () => {
    const report = await getAccountsReport();
    expect(report).toContain('Linked: 1,234.56');
    expect(report).not.toMatch(/reported/);
  });

  it('shows it under the account it belongs to, at the right scale', async () => {
    bankSays = -150050;
    await sync();

    const lines = (await getAccountsReport()).split('\n');

    const at = lines.indexOf('  Linked: 1,234.56');
    expect(lines[at + 1]).toBe(`    bank reported -1,500.50, last synced ${formatDate(new Date())}`);
    expect(lines.at(-1)).toMatch(/last balance the bank sync provider sent, not a live one/);
    expect(lines.filter((l) => l.startsWith('    bank reported'))).toHaveLength(1);
  });

  it('keeps the last figure when a sync brings none', async () => {
    bankSays = null;
    await sync();
    expect(await getAccountsReport()).toContain('bank reported -1,500.50');
  });

  it('shows a balance of zero, which is a figure and not a missing one', async () => {
    bankSays = 0;
    await sync();
    expect(await getAccountsReport()).toContain('bank reported 0.00');
  });

  it('says nothing once the account is unlinked', async () => {
    await internal.send('account-unlink', { id });
    expect(await getAccountsReport()).not.toMatch(/reported/);
  });
});
