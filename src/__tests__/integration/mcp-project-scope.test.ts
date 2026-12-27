/**
 * The MCP server keeps each project's state with that project, whatever its
 * own working directory:
 * - a project config stored under any spelling of the project's path (`.`)
 *   reaches that project's audit, and a config stored with no project reaches
 *   every project's audit;
 * - auditing project B writes only B's index, search finds B's functions
 *   there, and audit.health reports B's documentation coverage and maps B's
 *   files, storing that map with B, when the server's working directory is
 *   project A (whose undocumented functions would read 60 percent).
 *
 * Integration suite: the real server over the SDK's in-memory transport, on
 * the in-memory filesystem. The server's working directory is `process.cwd()`,
 * spied, since the overlay has no real directory to chdir into.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { rm } from 'fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../mcp.js';
import { CodeIndexDB } from '../../codeIndexDB.js';
import { writeProject } from '../../../test/hermetic/audit.js';

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };
type Violation = { rule: string; file: string };
/** The parts of the audit tool's answers asserted here. */
type AuditBody = {
  violations?: Record<string, { violations?: Violation[] }>;
  codeMap?: { mapId?: string; documentationCoverage?: number };
  content?: string;
  functions?: Array<{ name: string }>;
  success?: boolean;
  [key: string]: unknown;
};

let client: Client;
let serverCwd: string;
let other: string;

/** Call a tool and parse its JSON text payload. */
async function call(name: string, args: Record<string, unknown>): Promise<AuditBody> {
  const res = (await client.callTool({ name, arguments: args })) as ToolResult;
  if (res.isError) throw new Error(res.content[0].text);
  return JSON.parse(res.content[0].text) as AuditBody;
}

/** The rule IDs an `audit run` answer reports. */
const rulesOf = (body: AuditBody): string[] =>
  Object.values(body.violations ?? {}).flatMap((a) => (a.violations ?? []).map((v) => v.rule));

/** A class with three methods: over a stored classMethodsThreshold of 2, under the default 20. */
const THREE_METHODS = [
  '/** Counts things. */',
  'export class Counter {',
  '  /** One. */\n  one(): number { return 1; }',
  '  /** Two. */\n  two(): number { return 2; }',
  '  /** Three. */\n  three(): number { return 3; }',
  '}',
  '',
].join('\n');

/** Undocumented functions: 0% documentation coverage. */
const UNDOCUMENTED = 'export function a(): number { return 1; }\nexport function b(): number { return 2; }\n';
/** Documented functions: 100% documentation coverage. */
const DOCUMENTED = '/** One. */\nexport function c(): number { return 1; }\n/** Two. */\nexport function d(): number { return 2; }\n';

const project = (name: string, files: Record<string, string>): Record<string, string> => ({
  'package.json': JSON.stringify({ name, version: '1.0.0' }),
  ...files,
});

describe('MCP state stays with the project it belongs to', () => {
  beforeAll(async () => {
    serverCwd = await writeProject(project('server-cwd', { 'src/a.ts': UNDOCUMENTED, 'src/counter.ts': THREE_METHODS }), 'ca-mcp-cwd-');
    other = await writeProject(project('other', { 'src/c.ts': DOCUMENTED, 'src/counter.ts': THREE_METHODS }), 'ca-mcp-other-');
    vi.spyOn(process, 'cwd').mockReturnValue(serverCwd);
    const { server } = createMcpServer();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(clientSide);
  }, 60_000);

  afterEach(async () => {
    await call('config', { action: 'reset' });
    await call('config', { action: 'reset', projectPath: serverCwd });
  });

  afterAll(async () => {
    await client?.close();
    vi.restoreAllMocks();
    await rm(serverCwd, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  });

  it('a project config stored under `.` reaches that project\'s audit', async () => {
    expect(rulesOf(await call('audit', { action: 'run', path: serverCwd, indexFunctions: false }))).not.toContain('solid/class-size');
    await call('config', { action: 'set', analyzerName: 'solid', config: { classMethodsThreshold: 2 }, rationale: 'small classes in this test', projectPath: '.' });
    expect(rulesOf(await call('audit', { action: 'run', path: serverCwd, indexFunctions: false }))).toContain('solid/class-size');
  });

  it('a config stored with no project reaches another project\'s audit', async () => {
    await call('config', { action: 'set', analyzerName: 'solid', config: { classMethodsThreshold: 2 }, rationale: 'small classes in this test' });
    expect(rulesOf(await call('audit', { action: 'run', path: other, indexFunctions: false }))).toContain('solid/class-size');
  });

  it('auditing another project writes only its index', async () => {
    await call('audit', { action: 'run', path: other });
    const names = async (root: string): Promise<string[]> => {
      const db = CodeIndexDB.getInstance(undefined, root);
      await db.initialize();
      return (await db.functionIndex.getAllFunctions()).map((f) => f.name).sort();
    };
    expect(await names(other)).toEqual(expect.arrayContaining(['c', 'd']));
    expect(await names(serverCwd)).not.toEqual(expect.arrayContaining(['c']));
  });

  it('audit health reports the audited project\'s coverage and stores its map with it', async () => {
    const body = await call('audit', { action: 'health', path: other });
    expect(body.codeMap?.documentationCoverage).toBe(100);
    const files = await call('code_map', { action: 'get', mapId: body.codeMap?.mapId, sectionType: 'files', projectPath: other });
    expect(files.content).toContain('c.ts');
    expect(files.content).not.toContain('a.ts');
  });

  it('search finds an audited project\'s functions in that project\'s index', async () => {
    await call('audit', { action: 'run', path: other });
    const found = await call('search', { action: 'query', query: 'c', projectPath: other });
    expect((found.functions ?? []).map((f) => f.name)).toContain('c');
    expect(await call('search', { action: 'definition', name: 'd', projectPath: other })).toMatchObject({ name: 'd' });
  });
});
