#!/usr/bin/env node
// Start a built image and check that it can do its job: answer the MCP
// handshake, list the tools and open a SQLite database.
//
// usage: node scripts/smoke-image.mjs <image> <arch>
//
// The Actual server it is pointed at does not exist, on purpose: startup has
// to survive a failed connection, which is the regression #39 introduced and
// process-guards.ts fixed.
import { spawn, spawnSync } from 'node:child_process';

const [image, arch] = process.argv.slice(2);
if (!image || !arch) {
  console.error('usage: node scripts/smoke-image.mjs <image> <arch>');
  process.exit(2);
}

function fail(why) {
  console.error(`::error::${why}`);
  process.exit(1);
}

// The handshake never opens a database, so it passes with a SQLite binary
// that cannot load. Alpine is musl and each platform needs its own.
const sqlite = spawnSync(
  'docker',
  [
    'run', '--rm', '--entrypoint', 'node', image, '-e',
    "const db = new (require('better-sqlite3'))(':memory:');" +
      "console.log(process.arch, db.prepare('select 1 as ok').get().ok)",
  ],
  { encoding: 'utf8', timeout: 60_000 },
);
const said = sqlite.stdout?.trim();
const expected = `${arch === 'amd64' ? 'x64' : arch} 1`;
if (sqlite.status !== 0 || said !== expected) {
  fail(`the image cannot open a SQLite database on ${arch}: "${said}" ${sqlite.stderr ?? ''}`);
}

const server = spawn(
  'docker',
  [
    'run', '-i', '--rm',
    '-e', 'ACTUAL_SERVER_URL=http://127.0.0.1:1',
    '-e', 'ACTUAL_PASSWORD=ci',
    '-e', 'ACTUAL_BUDGET_ID=ci',
    image,
  ],
  { stdio: ['pipe', 'pipe', 'inherit'] },
);
const deadline = setTimeout(() => fail('the image did not list its tools in 60 seconds'), 60_000);
server.on('error', (error) => fail(`docker did not start: ${error.message}`));
server.on('exit', (code) => fail(`the image stopped before listing its tools, with code ${code}`));

const send = (message) => server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
send({
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'ci-smoke', version: '0' },
  },
});

let pending = '';
server.stdout.on('data', (chunk) => {
  pending += chunk;
  const lines = pending.split('\n');
  pending = lines.pop();
  for (const line of lines) {
    const message = JSON.parse(line);
    if (message.id === 1) {
      if (!message.result?.serverInfo) fail(`the handshake was refused: ${line}`);
      send({ method: 'notifications/initialized' });
      send({ id: 2, method: 'tools/list' });
    } else if (message.id === 2) {
      const tools = message.result?.tools ?? [];
      if (!tools.some((tool) => tool.name === 'list_accounts')) fail(`no tools: ${line}`);
      clearTimeout(deadline);
      server.removeAllListeners('exit');
      server.stdin.end();
      console.log(`${arch}: SQLite opens and the server lists ${tools.length} tools`);
    }
  }
});
