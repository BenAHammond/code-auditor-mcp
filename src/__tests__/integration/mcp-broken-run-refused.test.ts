/**
 * An MCP audit that did not run is refused, not reported. When the pipeline
 * throws, or the project's .codeauditor.json holds an invalid rule, the CLI
 * exits 1; `audit run` and `audit health` used to answer `success` with the
 * partial findings (and a health score), so an agent read a broken run as a
 * clean one. And `config set` refuses a value of the wrong kind
 * (`"20"` where a number belongs), which an audit would otherwise ignore or
 * crash on.
 *
 * Integration suite: the real server over the SDK's in-memory transport, on
 * the in-memory filesystem. The pipeline failure is the conventions index's
 * mining, which runs inside stage 2, made to throw.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { rm } from 'fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../mcp.js';
import { ConventionsIndex } from '../../codeIndex/conventions.js';
import { writeProject } from '../../../test/hermetic/audit.js';

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };

const SOURCE = 'export function total(a: number, b: number): number { return a + b; }\n';

let client: Client;
let project: string;
let badRules: string;

/** Call a tool; its error text, or '' when it answered. */
async function errorOf(name: string, args: Record<string, unknown>): Promise<string> {
  const res = (await client.callTool({ name, arguments: args })) as ToolResult;
  return res.isError ? res.content[0].text : '';
}

beforeAll(async () => {
  project = await writeProject({ 'package.json': '{"name":"p","version":"1.0.0"}', 'src/total.ts': SOURCE }, 'ca-mcp-broken-');
  badRules = await writeProject({
    'package.json': '{"name":"q","version":"1.0.0"}',
    'src/total.ts': SOURCE,
    '.codeauditor.json': JSON.stringify({ rules: [{ id: 'no-lodash', kind: 'import-ban' }] }),
  }, 'ca-mcp-badrules-');
  vi.spyOn(process, 'cwd').mockReturnValue(project);
  const { server } = createMcpServer();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  client = new Client({ name: 'e2e', version: '1.0.0' });
  await client.connect(clientSide);
}, 60_000);

afterEach(() => {
  vi.mocked(ConventionsIndex.prototype.mineAllConventions).mockRestore?.();
});

afterAll(async () => {
  vi.restoreAllMocks();
  await client?.close();
  await rm(project, { recursive: true, force: true });
  await rm(badRules, { recursive: true, force: true });
});

describe('an MCP audit that did not run', () => {
  it('answers as before when the run completes', async () => {
    expect(await errorOf('audit', { action: 'run', path: project })).toBe('');
  }, 60_000);

  it.each(['run', 'health'])('refuses audit %s when the pipeline threw', async (action) => {
    vi.spyOn(ConventionsIndex.prototype, 'mineAllConventions').mockImplementation(() => {
      throw new Error('database disk image is malformed');
    });
    const error = await errorOf('audit', { action, path: project });
    expect(error).toContain('pipeline failed');
    expect(error).toContain('database disk image is malformed');
  }, 60_000);

  it.each(['run', 'health'])('refuses audit %s when .codeauditor.json holds an invalid rule', async (action) => {
    const error = await errorOf('audit', { action, path: badRules });
    expect(error).toContain('Config error');
    expect(error).toContain('not enforced');
  }, 60_000);
});

describe('config set', () => {
  it('refuses a value of the wrong kind, naming the key and the kind it takes', async () => {
    const error = await errorOf('config', { action: 'set', analyzerName: 'solid', projectPath: project, config: { maxMethodsPerClass: '30' } });
    expect(error).toContain('maxMethodsPerClass');
    expect(error).toContain('must be a number');
  });

  it('refuses a string where a list belongs', async () => {
    const error = await errorOf('config', { action: 'set', analyzerName: 'dry', projectPath: project, config: { excludePatterns: '**/gen/**' } });
    expect(error).toContain('must be a list');
  });
});
