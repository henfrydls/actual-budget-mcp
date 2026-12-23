import { McpServer } from '@modelcontextprotocol/server';
import { registerAllTools } from './tools/index.js';
import { registerAllPrompts } from './prompts.js';
import { registerAllResources } from './resources.js';
import { serverInstructions } from './utils/instructions.js';
import { isReadOnly } from './utils/mode.js';
import { packageVersion } from './utils/version.js';
import { startedByPool } from './workers/worker-env.js';

/**
 * Say that the lists never change, about the lists this server has.
 *
 * What is registered at start is what there is. The SDK says the opposite
 * unless it is told, and a client that believes it keeps a stream open to
 * hear about a change: measured, Claude Code did. Told this, the SDK ends
 * such a stream as soon as it has answered.
 */
function listsNeverChange(server: McpServer): void {
  const { tools, prompts, resources } = server.server.getCapabilities();
  server.server.registerCapabilities({
    ...(tools && { tools: { listChanged: false } }),
    ...(prompts && { prompts: { listChanged: false } }),
    ...(resources && { resources: { listChanged: false } }),
  });
}

/**
 * One configured MCP server, built the same way wherever it is used (#228).
 *
 * stdio builds one of these and keeps it for the life of the process. HTTP
 * builds one per request, because a stateless transport has no session to
 * hold one in, and because the read path and the write path are the same
 * process with different tools registered.
 *
 * Building one is registration and nothing else: no connection is opened, no
 * budget is touched, and the engine behind the tools is shared by every
 * server this makes. It is the list of what can be called, not a second copy
 * of anything.
 */
export function createMcpServer(
  options: { readOnly?: boolean; includeRepairSync?: boolean } = {},
): McpServer {
  const readOnly = options.readOnly ?? isReadOnly();

  const server = new McpServer(
    { name: 'actual-budget-mcp', version: packageVersion },
    {
      // What the protocol calls instructions: the conventions that hold
      // across the tools, said once at connection rather than inferred from
      // forty descriptions (#222). Read-only drops the paragraphs about
      // writing, which describe tools this server does not have.
      instructions: serverInstructions({ readOnly }),
      // Only in a worker, and only because a worker has something to say
      // upwards: its budget's name, which the front end cannot read without
      // opening the budget itself (#229). Declaring it changes what
      // `initialize` answers, so every other server declares nothing new.
      ...(startedByPool() ? { capabilities: { logging: {} } } : {}),
    },
  );

  registerAllTools(server, { readOnly, includeRepairSync: options.includeRepairSync });
  // Prompts ask the tool registry what was offered, which is a module-level
  // record overwritten by the call above. That holds because building a
  // server is synchronous from end to end: nothing can register tools
  // between these two lines.
  registerAllPrompts(server);
  registerAllResources(server);
  listsNeverChange(server);

  return server;
}
