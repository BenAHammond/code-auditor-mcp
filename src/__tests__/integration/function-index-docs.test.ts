/**
 * The function index keeps each function's doc comment, so the code map and
 * audit.health report documentation coverage as the share of functions that
 * really carry one, and a Go function's `//` comment reaches its index row.
 *
 * Integration suite: TypeScript through the real MCP server's audit.health
 * (SDK client over the in-memory transport); Go through runAudit's index rows.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { rm } from 'fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../mcp.js';
import { auditFiles, writeProject } from '../../../test/hermetic/audit.js';

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };

let client: Client;
const roots: string[] = [];

/** audit.health's code-map documentation coverage for a project of these files. */
async function coverageOf(files: Record<string, string>): Promise<number | undefined> {
  const root = await writeProject({ 'package.json': JSON.stringify({ name: 'docs', version: '1.0.0' }), ...files }, 'ca-docs-');
  roots.push(root);
  const res = (await client.callTool({ name: 'audit', arguments: { action: 'health', path: root } })) as ToolResult;
  if (res.isError) throw new Error(res.content[0].text);
  return (JSON.parse(res.content[0].text) as { codeMap?: { documentationCoverage?: number } }).codeMap?.documentationCoverage;
}

describe('documentation coverage counts the functions that carry a doc comment', () => {
  beforeAll(async () => {
    const { server } = createMcpServer();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(clientSide);
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  it('is 100 percent when every function, arrow and method is documented', async () => {
    expect(await coverageOf({
      'src/a.ts': [
        '/** Adds one. */',
        'export function inc(n: number): number { return n + 1; }',
        '/** Doubles. */',
        'export const double = (n: number): number => n * 2;',
        '/** Counts. */',
        'export class Counter {',
        '  /** The next count. */',
        '  next(n: number): number { return n + 1; }',
        '}',
        '',
      ].join('\n'),
    })).toBe(100);
  });

  it('is 50 percent when half the functions are documented', async () => {
    expect(await coverageOf({
      'src/a.ts': '/** Adds one. */\nexport function inc(n: number): number { return n + 1; }\nexport function dec(n: number): number { return n - 1; }\n',
    })).toBe(50);
  });
});

describe('a Go function\'s doc comment reaches its index row', () => {
  it('stores the // comment above a func on that func\'s row', async () => {
    const { result } = await auditFiles({
      'go.mod': 'module example.com/docs\n\ngo 1.22\n',
      'main.go': 'package main\n\n// Add returns the sum of a and b.\nfunc Add(a, b int) int { return a + b }\n\nfunc sub(a, b int) int { return a - b }\n',
    }, { indexFunctions: true });
    const rows = Object.values(result.metadata.fileToFunctionsMap ?? {}).flat() as Array<{ name: string; jsDoc?: { description?: string } }>;
    expect(rows.find((r) => r.name === 'Add')?.jsDoc?.description).toContain('Add returns the sum of a and b.');
    expect(rows.find((r) => r.name === 'sub')?.jsDoc).toBeUndefined();
  });
});
