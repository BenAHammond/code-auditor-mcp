/**
 * No MCP tool offers a whitelist: no check reads whitelist entries (name
 * whitelists were dropped in spec-17), so the config tool refuses the old
 * whitelist actions with the list of its valid actions, and no workflow the
 * guide tool hands out tells an agent to whitelist something.
 *
 * Integration suite: the real server over the SDK's in-memory transport.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../mcp.js';

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };

let client: Client;

/** Call a tool and return its JSON text payload, parsed. */
async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = (await client.callTool({ name, arguments: args })) as ToolResult;
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

describe('the MCP server offers no whitelist', () => {
  beforeAll(async () => {
    const { server } = createMcpServer();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(clientSide);
  }, 60_000);

  afterAll(async () => {
    await client?.close();
  });

  it('refuses config whitelist_add as an unknown action and lists the valid ones', async () => {
    const body = await call('config', { action: 'whitelist_add', name: 'MyContextProvider', type: 'framework-class' });
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/^Invalid action "whitelist_add" for tool "config"\. Valid actions: get, set, reset, generate, rules_list, rules_check\.$/);
  });

  it('hands out no workflow step or tip that names a whitelist', async () => {
    const configuration = JSON.stringify(await call('guide', { action: 'get', scenario: 'analyzer-configuration' }));
    expect(configuration).toContain('"tool":"config"');
    expect(configuration.toLowerCase()).not.toContain('whitelist');
    expect(JSON.stringify(await call('guide', { action: 'get' })).toLowerCase()).not.toContain('whitelist');
  });
});
