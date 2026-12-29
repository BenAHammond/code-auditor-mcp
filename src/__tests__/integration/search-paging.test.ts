/**
 * Search filters before it pages, and a sync that drops files says so.
 *
 * Search filters before it pages. Excluded terms (`-beta`) and the filters the
 * SQL query does not compile (a call's `filters`) were applied after
 * LIMIT/OFFSET, so a page came back short or empty while later functions
 * matched, and `totalCount` counted the functions they drop.
 *
 * A directory `index sync` answered `success: true`, "Synced N files", while
 * files failed to parse and were missing from the index; now `success` is
 * false and the message counts the failures.
 *
 * Integration suite: the real MCP server over the SDK's in-memory transport,
 * an index synced from a project on the in-memory filesystem.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { rm } from 'fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { promises as fsp } from 'fs';
import { createMcpServer } from '../../mcp.js';
import { initParsers } from '../../languages/index.js';
import { writeProject } from '../../../test/hermetic/audit.js';

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };
type SearchBody = { functions: Array<{ name: string; filePath: string }>; totalCount: number };

/** Documented handlers: `handleAlpha0..3` in src/alpha, `handleBeta0..3` in src/beta. */
const handlers = (group: string): string =>
  [0, 1, 2, 3].map((i) => `/** Handle ${group} request ${i}. */\nexport function handle${group}${i}(): number { return ${i}; }\n`).join('\n');

let client: Client;
let project: string;

async function call(name: string, args: Record<string, unknown>): Promise<SearchBody> {
  const res = (await client.callTool({ name, arguments: args })) as ToolResult;
  if (res.isError) throw new Error(res.content[0].text);
  return JSON.parse(res.content[0].text) as SearchBody;
}

beforeAll(async () => {
  // Alpha sorts first, so a page cut before filtering holds only alpha handlers.
  project = await writeProject({
    'package.json': '{"name":"p","version":"1.0.0"}',
    'src/alpha/handlers.ts': handlers('Alpha'),
    'src/beta/handlers.ts': handlers('Beta'),
  }, 'ca-search-paging-');
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  const { server } = createMcpServer();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: 'e2e', version: '1.0.0' });
  await client.connect(clientSide);
  await initParsers(); // as the server's main() does before it serves
  const synced = (await client.callTool({ name: 'index', arguments: { action: 'sync', projectPath: project } })) as ToolResult;
  expect(JSON.parse(synced.content[0].text)).toMatchObject({ success: true, addedFunctions: 8 });
}, 60_000);

afterAll(async () => {
  vi.restoreAllMocks();
  await client?.close();
  await rm(project, { recursive: true, force: true });
});

describe('search pages after it filters', () => {
  it('fills a page from a call\'s filters and counts only what they keep', async () => {
    const page = await call('search', { action: 'query', query: 'handle', filters: { filePath: 'src/beta' }, limit: 2, projectPath: project });
    expect(page.functions).toHaveLength(2);
    expect(page.functions.every((f) => f.filePath.includes('src/beta'))).toBe(true);
    expect(page.totalCount).toBe(4);
  });

  it('pages through the rest with offset', async () => {
    const rest = await call('search', { action: 'query', query: 'handle', filters: { filePath: 'src/beta' }, limit: 2, offset: 2, projectPath: project });
    expect(rest.functions).toHaveLength(2);
    expect(rest.totalCount).toBe(4);
  });

  it('fills a page and counts after excluded terms', async () => {
    const page = await call('search', { action: 'query', query: 'handle -alpha', limit: 2, projectPath: project });
    expect(page.functions.map((f) => f.name).every((n) => n.startsWith('handleBeta'))).toBe(true);
    expect(page.functions).toHaveLength(2);
    expect(page.totalCount).toBe(4);
  });
});

describe('a directory sync that drops files', () => {
  it('is not a success, and its message counts the files missing from the index', async () => {
    const realRead = fsp.readFile.bind(fsp);
    const spy = vi.spyOn(fsp, 'readFile').mockImplementation(((file: Parameters<typeof fsp.readFile>[0], ...rest: unknown[]) =>
      String(file).includes('src/beta/') ? Promise.reject(new Error('EIO: i/o error')) : realRead(file, ...(rest as []))) as typeof fsp.readFile);
    try {
      const res = (await client.callTool({ name: 'index', arguments: { action: 'sync', projectPath: project } })) as ToolResult;
      const body = JSON.parse(res.content[0].text) as { success: boolean; message: string; errors: unknown[] };
      expect(body.success).toBe(false);
      expect(body.errors).toHaveLength(1);
      expect(body.message).toContain('1 file failed to sync and is missing from the index');
      expect(body.message).toContain('EIO');
    } finally {
      spy.mockRestore();
    }
  });
});
