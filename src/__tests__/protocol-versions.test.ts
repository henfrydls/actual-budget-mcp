import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

vi.mock('@actual-app/api', () => ({
  default: {},
  utils: {
    amountToInteger: (a: number) => Math.round(a * 100),
    integerToAmount: (c: number) => c / 100,
  },
}));
vi.mock('../connection.js', () => ({
  ensureConnection: vi.fn().mockRejectedValue(new Error('no connection in this test')),
  getInternal: vi.fn(),
}));

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { startHttpServer } from '../http.js';
import { MAX_SUBSCRIPTIONS } from '../utils/subscriptions.js';
import { serveOverStdio } from '../stdio.js';

const READ_TOKEN = `read-${'7a3f91c2b5e08d46'.repeat(2)}`;
const WRITE_TOKEN = `write-${'2e8b47d1c6a09f35'.repeat(2)}`;
const MODERN = '2026-07-28';

const ERAS = [
  { era: 'legacy', opens: 'with initialize', mode: 'legacy' as const },
  { era: 'modern', opens: `on ${MODERN}`, mode: { pin: MODERN } },
];

/**
 * Both protocols, from one server (#324).
 *
 * 2026-07-28 has no `initialize` and no sessions, and most clients still open
 * with the handshake that came before it. Neither may notice the other.
 */
describe.each(ERAS)('a client that opens $opens', ({ era, mode }) => {
  let http: Server;
  let base = '';
  const clients: Client[] = [];

  beforeAll(async () => {
    http = await startHttpServer({
      port: 0,
      host: '127.0.0.1',
      readToken: READ_TOKEN,
      writeToken: WRITE_TOKEN,
    });
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
  });

  afterAll(async () => {
    await new Promise((resolve) => http.close(() => resolve(undefined)));
  });

  function newClient(): Client {
    const client = new Client({ name: 'test', version: '0' }, { versionNegotiation: { mode } });
    clients.push(client);
    return client;
  }

  async function overHttp(path: string, token: string): Promise<Client> {
    const client = newClient();
    await client.connect(
      new StreamableHTTPClientTransport(new URL(base + path), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    return client;
  }

  async function overStdio(): Promise<Client> {
    const client = newClient();
    const [near, far] = InMemoryTransport.createLinkedPair();
    serveOverStdio(() => undefined, far);
    await client.connect(near);
    return client;
  }

  const names = async (client: Client) => (await client.listTools()).tools.map((tool) => tool.name);

  it('is served over stdio', async () => {
    const client = await overStdio();

    expect(client.getProtocolEra()).toBe(era);
    expect(await names(client)).toContain('create_transaction');
    expect(client.getInstructions()).toContain('Actual Budget');
  });

  it('is offered what its token allows over HTTP, and no more', async () => {
    const read = await overHttp('/mcp', READ_TOKEN);
    const write = await overHttp('/mcp-write', WRITE_TOKEN);

    expect(read.getProtocolEra()).toBe(era);
    expect(await names(read)).toContain('get_transactions');
    expect(await names(read)).not.toContain('create_transaction');
    expect(await names(write)).toContain('create_transaction');
    await expect(overHttp('/mcp-write', READ_TOKEN)).rejects.toThrow();
  });

  it('cannot call a write tool on the read path', async () => {
    const read = await overHttp('/mcp', READ_TOKEN);

    await expect(read.callTool({ name: 'create_transaction', arguments: {} })).rejects.toThrow(
      /not found/,
    );
  });

  it('is not told to wait for lists that never change', async () => {
    for (const client of [await overStdio(), await overHttp('/mcp', READ_TOKEN)]) {
      const { tools, prompts, resources } = client.getServerCapabilities() ?? {};

      expect(tools, 'this server has tools').toBeDefined();
      for (const list of [tools, prompts, resources]) expect(list?.listChanged).not.toBe(true);
    }
  });
});

describe('the budget, over stdio', () => {
  const envelope = {
    'io.modelcontextprotocol/protocolVersion': MODERN,
    'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const send = async (...messages: Array<{ method: string; params: Record<string, unknown> }>) => {
    const inUse = vi.fn();
    const [near, far] = InMemoryTransport.createLinkedPair();
    serveOverStdio(inUse, far);
    const replies: unknown[] = [];
    near.onmessage = (reply) => replies.push(reply);
    await near.start();
    for (const [id, message] of messages.entries()) {
      await near.send({ jsonrpc: '2.0', id, ...message });
      await vi.waitFor(() => expect(replies).toHaveLength(id + 1));
    }
    await near.close();
    return { inUse, replies };
  };
  const discover = { method: 'server/discover', params: { _meta: envelope } };

  it('is not opened for a client that only asks what this server speaks', async () => {
    const { inUse, replies } = await send(discover);

    expect(JSON.stringify(replies)).toContain(MODERN);
    expect(inUse).not.toHaveBeenCalled();
  });

  it('is opened once by whatever comes next', async () => {
    const list = { method: 'tools/list', params: { _meta: envelope } };

    expect((await send(discover, list, list)).inUse).toHaveBeenCalledTimes(1);
  });

  it('is opened by the older handshake', async () => {
    const initialize = {
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '0' },
      },
    };

    expect((await send(initialize)).inUse).toHaveBeenCalledTimes(1);
  });
});

describe('a subscription over HTTP', () => {
  it('is answered and ended, rather than kept open', async () => {
    const http = await startHttpServer({ port: 0, host: '127.0.0.1', readToken: READ_TOKEN });
    try {
      const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
      const listen = async () => {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${READ_TOKEN}`,
            'mcp-protocol-version': MODERN,
            'mcp-method': 'subscriptions/listen',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'subscriptions/listen',
            params: {
              notifications: { toolsListChanged: true, resourcesListChanged: true },
              _meta: {
                'io.modelcontextprotocol/protocolVersion': MODERN,
                'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          }),
          // `text()` only resolves when the server ends the stream.
          signal: AbortSignal.timeout(3_000),
        });
        return response.text();
      };

      // More than the limit, one after another: none of them is still held.
      for (let i = 0; i < MAX_SUBSCRIPTIONS + 4; i += 1) {
        expect(await listen()).toContain('notifications/subscriptions/acknowledged');
      }
    } finally {
      await new Promise((resolve) => http.close(() => resolve(undefined)));
    }
  }, 30_000);
});
