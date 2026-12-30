/**
 * The MCP server itself, free of any transport.
 *
 * `index.ts` speaks it over stdio with a person's own credential; the API
 * serves it at `/mcp` to chat apps, one instance per request.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ApiError, type ApiClient } from './client';
import { isDestructive, reachesOutside, runTool, TOOLS, type ToolDefinition } from './tools';

export interface ServerTool {
  readonly tool: ToolDefinition;
  readonly inputSchema?: Record<string, unknown>;
  readonly omit?: readonly string[];
  /** Extra fields for the listing, such as `securitySchemes`. */
  readonly extra?: Record<string, unknown>;
}

export interface ServerOptions {
  readonly tools?: readonly ServerTool[];
  readonly version?: string;
  readonly instructions?: string;
  /** Results without indentation, for a caller that pays for every token. */
  readonly compact?: boolean;
  /** Called before a tool runs. */
  readonly onCall?: (tool: ToolDefinition) => Promise<void>;
}

export function createServer(client: ApiClient, options: ServerOptions = {}): Server {
  const tools: readonly ServerTool[] = options.tools ?? TOOLS.map((tool) => ({ tool }));
  const server = new Server(
    { name: 'outreachgraph', title: 'OutreachGraph', version: options.version ?? '0.25.0' },
    {
      capabilities: { tools: {} },
      ...(options.instructions ? { instructions: options.instructions } : {}),
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    // Newer clients require these three on every list and drop the whole
    // answer when one is missing. Older ones ignore them.
    resultType: 'complete',
    ttlMs: 300_000,
    cacheScope: 'private',
    tools: tools.map(({ tool, inputSchema, extra }) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: (inputSchema ?? tool.inputSchema) as { type: 'object' },
      annotations: {
        title: tool.title,
        readOnlyHint: tool.readOnly,
        destructiveHint: isDestructive(tool),
        openWorldHint: reachesOutside(tool),
      },
      ...extra,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const entry = tools.find(({ tool }) => tool.name === request.params.name);
    if (!entry) return errorResult(`No such tool: ${request.params.name}`);

    const args = Object.fromEntries(
      Object.entries(request.params.arguments ?? {}).filter(([key]) => !entry.omit?.includes(key)),
    );

    try {
      await options.onCall?.(entry.tool);
      const result = await runTool(entry.tool, client, args);
      return {
        content: [
          {
            type: 'text' as const,
            text: options.compact ? JSON.stringify(result) : JSON.stringify(result, null, 2),
          },
        ],
      };
    } catch (error) {
      return errorResult(describe(error));
    }
  });

  return server;
}

/**
 * Turns a failure into something an agent can act on.
 *
 * A policy refusal is the interesting case and is deliberately not dressed up
 * as a transient error. It names the gate and says the decision is final, so a
 * caller retries something *different* rather than the same call again — which
 * is what a vague "request failed" reliably produces.
 */
export function describe(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'policy_denied') {
      return [
        `Refused by the policy engine: ${error.message}`,
        '',
        'This is a deterministic decision, not a rate limit and not a transient failure.',
        'Retrying the same call will produce the same answer.',
        'If the network is one the product may not automate, use share_link to get a',
        'prefilled composer a person can post themselves.',
        error.details ? `Details: ${JSON.stringify(error.details)}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    }

    if (error.status === 401 || error.status === 403) {
      return `Not permitted: ${error.message}. Check the token and workspace this server is configured with.`;
    }

    return `${error.code}: ${error.message}`;
  }

  return error instanceof Error ? error.message : String(error);
}

function errorResult(text: string) {
  return { content: [{ type: 'text' as const, text }], isError: true };
}
