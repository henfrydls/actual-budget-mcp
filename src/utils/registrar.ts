import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { servesManyBudgets } from './budgets.js';

/** What a tool answers. */
export interface ToolReply {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface PromptReply {
  messages: Array<{ role: 'user' | 'assistant'; content: { type: 'text'; text: string } }>;
}

/** What a client is told about a tool besides its description. */
export interface ToolHints {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/**
 * The registration interface the tools, prompts and resources here use.
 *
 * It is ours, not the SDK's: every wrapper (toolset, budget id, read sync,
 * in-flight count) works by intercepting it, and `sdkRegistrar` is the one
 * place that turns it into the SDK's own call.
 */
export interface Registrar {
  tool<Shape extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: Shape,
    annotations: ToolHints,
    handler: (args: z.infer<z.ZodObject<Shape>>) => Promise<ToolReply>,
  ): unknown;
  prompt<Shape extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: Shape,
    handler: (args: z.infer<z.ZodObject<Shape>>) => Promise<PromptReply>,
  ): unknown;
  resource(
    name: string,
    uri: string,
    metadata: { description?: string; mimeType?: string },
    handler: () => Promise<{ contents: Array<{ uri: string; text: string; mimeType?: string }> }>,
  ): unknown;
}

/** A real server, or something that already registers (a stub in a test). */
export function sdkRegistrar(server: McpServer | Registrar): Registrar {
  if (!('registerTool' in server)) return server;
  return {
    tool: (name, description, shape, annotations, handler) =>
      server.registerTool(
        name,
        { description, inputSchema: closedObject(shape), annotations },
        handler as never,
      ),
    prompt: (name, description, shape, handler) =>
      server.registerPrompt(name, { description, argsSchema: z.object(shape) }, handler as never),
    resource: (name, uri, metadata, handler) =>
      server.registerResource(name, uri, metadata, handler),
  };
}

/**
 * The shape as an object that tells a client it takes nothing else (#280).
 *
 * `additionalProperties: false` is the line that tells a model not to invent
 * an argument. zod 3 emitted it by default and zod 4 does not, so it is said
 * on purpose. With one budget it is only said: an unknown argument is still
 * stripped and the call goes through.
 *
 * With several it is refused. A mistyped `budget_id` was stripped like any
 * other, and the call went to the default budget, writes included.
 *
 * An empty shape says nothing. A tool that takes no arguments never had it.
 */
function closedObject(shape: z.ZodRawShape) {
  if (Object.keys(shape).length === 0) return z.object(shape);
  if (!servesManyBudgets()) return z.object(shape).meta({ additionalProperties: false });
  return z.strictObject(shape, {
    error: (issue) =>
      issue.code === 'unrecognized_keys'
        ? `This tool has no argument called ${issue.keys.map((key) => `"${key}"`).join(', ')}, ` +
          'so nothing was done. It takes: ' +
          `${Object.keys(shape).join(', ')}. The budget goes in budget_id.`
        : undefined,
  });
}
