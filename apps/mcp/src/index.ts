#!/usr/bin/env bun
/**
 * OutreachGraph as an MCP server.
 *
 * The pitch in one sentence: this is a go-to-market tool an agent can drive
 * that **cannot be talked into breaking a platform's terms**, because the
 * refusal is a pure function on the server rather than an instruction in a
 * prompt.
 *
 * Everything here is a thin translation layer over `/api/v1`. That is
 * deliberate and load-bearing — see `tools.ts` — so this file's only jobs are
 * to speak the protocol, hand a caller's arguments to a tool, and turn an API
 * error into something an agent can act on rather than retry blindly.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createClient } from './client';
import { configWithDevice } from './device-session';
import { createServer } from './server';

export { createServer, describe } from './server';

async function main(): Promise<void> {
  const client = createClient(await configWithDevice());
  const server = createServer(client);
  await server.connect(new StdioServerTransport());
}

// `import.meta.main` is false when this module is imported by a test, which is
// what keeps the server from trying to speak MCP down a test runner's stdout.
if (import.meta.main) {
  main().catch((error: unknown) => {
    // stderr, never stdout: stdout is the protocol channel and a stray line
    // there corrupts the session rather than reporting the problem.
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
