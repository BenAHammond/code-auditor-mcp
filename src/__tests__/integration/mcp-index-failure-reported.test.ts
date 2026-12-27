/**
 * An MCP audit whose function sync fails says so. `audit run` and
 * `audit health` used to drop the sync error in an empty catch and answer as
 * if the index were current; now the answer carries
 * `functionIndexing: { success: false, error }` and the audit's findings,
 * and health builds no code map from the stale index. A sync that succeeds
 * answers as before.
 *
 * Integration suite: the real server over the SDK's in-memory transport, on
 * the in-memory filesystem. The failure is the index's own batch write,
 * made to throw.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { rm } from 'fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../mcp.js';
import { CodeIndexDB } from '../../codeIndexDB.js';
import { writeProject } from '../../../test/hermetic/audit.js';

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };
/** The parts of the audit tool's answers asserted here. */
type AuditBody = {
  violations?: Record<string, { violations?: Array<{ rule: string }> }>;
  functionIndexing?: { success: boolean; error?: string; syncStats?: { added: number } };
  codeMap?: unknown;
  healthScore?: number;
};

/** What the failing index write throws. */
const DISK_FULL = 'database or disk is full';

/** An undocumented function: the audit reports a documentation finding on it. */
const SOURCE = 'export function total(a: number, b: number): number { return a + b; }\n';

let client: Client;
let project: string;

/** Call a tool and parse its JSON text payload. */
async function call(name: string, args: Record<string, unknown>): Promise<AuditBody> {
  const res = (await client.callTool({ name, arguments: args })) as ToolResult;
  if (res.isError) throw new Error(res.content[0].text);
  return JSON.parse(res.content[0].text) as AuditBody;
}

/** Make the next index sync throw, as a full disk would. */
const failSync = (): void => {
  vi.spyOn(CodeIndexDB.prototype, 'syncFileIndexBatch').mockRejectedValue(new Error(DISK_FULL));
};

beforeAll(async () => {
  project = await writeProject({ 'package.json': '{"name":"p","version":"1.0.0"}', 'src/total.ts': SOURCE }, 'ca-mcp-indexfail-');
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  const { server } = createMcpServer();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: 'e2e', version: '1.0.0' });
  await client.connect(clientSide);
}, 60_000);

afterEach(() => {
  vi.mocked(CodeIndexDB.prototype.syncFileIndexBatch).mockRestore?.();
});

afterAll(async () => {
  await client?.close();
  vi.restoreAllMocks();
  await rm(project, { recursive: true, force: true });
});

describe('a failed function sync is reported, not swallowed', () => {
  it('audit run names the failure and still returns the findings', async () => {
    failSync();
    const body = await call('audit', { action: 'run', path: project });
    expect(body.functionIndexing).toEqual({ success: false, error: `Function indexing failed: ${DISK_FULL}` });
    const rules = Object.values(body.violations ?? {}).flatMap((a) => (a.violations ?? []).map((v) => v.rule));
    expect(rules.length).toBeGreaterThan(0);
  });

  it('audit health names the failure and builds no code map', async () => {
    failSync();
    const body = await call('audit', { action: 'health', path: project });
    expect(body.functionIndexing).toEqual({ success: false, error: `Function indexing failed: ${DISK_FULL}` });
    expect(body.codeMap).toBeUndefined();
    expect(typeof body.healthScore).toBe('number');
  });

  it('a sync that succeeds answers as before', async () => {
    const run = await call('audit', { action: 'run', path: project });
    expect(run.functionIndexing).toBeUndefined();
    const health = await call('audit', { action: 'health', path: project });
    expect(health.functionIndexing?.success).toBe(true);
    expect(health.functionIndexing?.syncStats).toBeDefined();
  });
});
