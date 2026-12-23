import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

// These run the compiled server, so they need a build first.
const BUILT = existsSync('dist/index.js');

/**
 * What a person sees, and pastes into an issue, when the check fails (#325).
 *
 * The engine prints the whole request body when a sign-in is answered with
 * 200 and an error, so the server here answers exactly that.
 */
describe.skipIf(!BUILT)('the output of a failed connection check', () => {
  let server: Server;
  let url: string;
  let home: string;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'cli-secrets-'));
    server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ status: 'error', reason: 'invalid-password' }));
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((done) => server.close(done));
    rmSync(home, { recursive: true, force: true });
  });

  function run(args: string[], password: string): Promise<{ out: string; err: string }> {
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, args, {
        env: {
          ...process.env,
          HOME: home,
          ACTUAL_DATA_DIR: join(home, 'data'),
          ACTUAL_SERVER_URL: url,
          ACTUAL_BUDGET_ID: 'budget-1',
          ACTUAL_PASSWORD: password,
          ACTUAL_SESSION_TOKEN: '',
        },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.on('data', (chunk) => (err += chunk));
      child.on('error', fail);
      child.on('close', () => done({ out, err }));
    });
  }

  it.each([
    ['--verify', ['dist/index.js', '--verify'], 'plainPassw0rd', 'plainPassw0rd'],
    ['--verify, with a quote in the password', ['dist/index.js', '--verify'], 'pa"ssw0rd', 'ssw0rd'],
    ['the connection test', ['dist/test-connection.js'], 'plainPassw0rd', 'plainPassw0rd'],
  ])('%s does not show the password', async (_name, args, password, mark) => {
    const { out, err } = await run(args, password);

    // The body was printed, on stdout: without this the test would pass on a
    // run that never got as far as signing in.
    expect(out).toContain('"password": "***"');
    expect(out).not.toContain(mark);
    expect(err).not.toContain(mark);
  });
});
