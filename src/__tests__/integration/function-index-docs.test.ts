/**
 * The function index keeps each function's doc comment, so the code map and
 * audit.health report documentation coverage as the share of functions that
 * really carry one, and a Go function's `//` comment reaches its index row.
 * Each row keeps the function's signature: its parameters with their types and
 * its declared return type (every row was stored with none).
 *
 * Integration suite: TypeScript through the real MCP server's audit.health
 * (SDK client over the in-memory transport); Go through runAudit's index rows.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { rm } from 'fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../mcp.js';
import { CodeIndexDB } from '../../codeIndexDB.js';
import { initParsers } from '../../languages/index.js';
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

describe('documentation coverage counts the functions that carry a doc comment', () => {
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

describe('an index row keeps its function\'s signature', () => {
  /** Sync a project of these files through the index tool; its rows by name. */
  async function synced(files: Record<string, string>): Promise<Map<string, { parameters?: unknown[]; returnType?: string | null }>> {
    await initParsers();
    const root = await writeProject({ 'package.json': JSON.stringify({ name: 'sig', version: '1.0.0' }), ...files }, 'ca-sig-');
    roots.push(root);
    const res = (await client.callTool({ name: 'index', arguments: { action: 'sync', projectPath: root } })) as ToolResult;
    expect(JSON.parse(res.content[0].text)).toMatchObject({ success: true });
    const db = CodeIndexDB.getInstance(undefined, root);
    await db.initialize();
    return new Map((await db.functionIndex.getAllFunctions()).map((f) => [f.name, f]));
  }

  it('stores a TypeScript function\'s, arrow\'s and method\'s parameters with their types, and the return type', async () => {
    const rows = await synced({
      'src/a.ts': [
        '/** Adds. */',
        'export function addNumbers(a: number, b?: string, c = 2): Promise<number> { return Promise.resolve(a + c); }',
        '/** Doubles. */',
        'export const double = (n: number): number => n * 2;',
        '/** Counts. */',
        'export class Counter {',
        '  /** The next count. */',
        '  next(step: number) { return step + 1; }',
        '}',
        '',
      ].join('\n'),
    });
    expect(rows.get('addNumbers')).toMatchObject({
      parameters: [
        { name: 'a', type: 'number', optional: false },
        { name: 'b', type: 'string', optional: true },
        { name: 'c', optional: true, defaultValue: '2' },
      ],
      returnType: 'Promise<number>',
    });
    expect(rows.get('double')).toMatchObject({ parameters: [{ name: 'n', type: 'number' }], returnType: 'number' });
    // No declared return type: none stored, not an inferred one.
    expect(rows.get('next')).toMatchObject({ parameters: [{ name: 'step', type: 'number' }] });
    expect(rows.get('next')?.returnType ?? null).toBeNull();
  });

  it('stores a Go function\'s parameters and its result list', async () => {
    const rows = await synced({
      'go.mod': 'module example.com/sig\n\ngo 1.22\n',
      'main.go': 'package main\n\n// Div divides.\nfunc Div(a, b int) (int, error) { return a / b, nil }\n',
    });
    expect(rows.get('Div')).toMatchObject({
      parameters: [{ name: 'a', type: 'int' }, { name: 'b', type: 'int' }],
      returnType: '(int, error)',
    });
  });
});
