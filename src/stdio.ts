import type { Transport } from '@modelcontextprotocol/server';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { createMcpServer } from './mcp-server.js';
import { MAX_SUBSCRIPTIONS } from './utils/subscriptions.js';

/**
 * Serve one client over stdio, in whichever protocol it opens with (#324).
 *
 * `inUse` runs once, when the client sends something other than
 * `server/discover`. A client that speaks both protocols starts a process
 * only to ask that, kills it, and starts the one it will use. Opening the
 * budget in the first one was a download thrown away, and killing it half way
 * left its session on the Actual server for good: measured, one per
 * connection.
 */
export function serveOverStdio(
  inUse: () => void,
  transport: Transport = new StdioServerTransport(),
): void {
  serveStdio(() => createMcpServer(), { transport, maxSubscriptions: MAX_SUBSCRIPTIONS });

  const deliver = transport.onmessage;
  let told = false;
  transport.onmessage = (message, extra) => {
    if (!told && !('method' in message && message.method === 'server/discover')) {
      told = true;
      inUse();
    }
    deliver?.(message, extra);
  };
}
