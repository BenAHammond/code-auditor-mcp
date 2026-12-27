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
import { join } from 'node:path';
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

/** A class with three methods: over a stored maxMethodsPerClass of 2, under the default 20. */
const THREE_METHODS = [
  '/** Counts things. */',
  'export class Counter {',
  '  /** One. */\n  one(): number { return 1; }',
  '  /** Two. */\n  two(): number { return 2; }',
  '  /** Three. */\n  three(): number { return 3; }',
  '}',
  '',
].join('\n');

/** The rationale every lowered maxMethodsPerClass here carries. */
const SMALL_CLASSES = 'small classes in this test';

/** Undocumented functions: 0% documentation coverage. */
const UNDOCUMENTED = 'export function a(): number { return 1; }\nexport function b(): number { return 2; }\n';
/** Documented functions: 100% documentation coverage. */
const DOCUMENTED = '/** One. */\nexport function c(): number { return 1; }\n/** Two. */\nexport function d(): number { return 2; }\n';

const project = (name: string, files: Record<string, string>): Record<string, string> => ({
  'package.json': JSON.stringify({ name, version: '1.0.0' }),
  ...files,
});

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

describe('MCP state stays with the project it belongs to', () => {
  it('a project config stored under `.` reaches that project\'s audit', async () => {
    expect(rulesOf(await call('audit', { action: 'run', path: serverCwd, indexFunctions: false }))).not.toContain('solid/class-size');
    await call('config', { action: 'set', analyzerName: 'solid', config: { maxMethodsPerClass: 2 }, rationale: SMALL_CLASSES, projectPath: '.' });
    expect(rulesOf(await call('audit', { action: 'run', path: serverCwd, indexFunctions: false }))).toContain('solid/class-size');
  });

  it('a config stored for the project root reaches an audit of its src directory', async () => {
    await call('config', { action: 'set', analyzerName: 'solid', config: { maxMethodsPerClass: 2 }, rationale: SMALL_CLASSES, projectPath: serverCwd });
    expect(rulesOf(await call('audit', { action: 'run', path: join(serverCwd, 'src'), indexFunctions: false }))).toContain('solid/class-size');
  });

  it('a config stored for the src directory reaches an audit of the project root', async () => {
    await call('config', { action: 'set', analyzerName: 'solid', config: { maxMethodsPerClass: 2 }, rationale: SMALL_CLASSES, projectPath: join(serverCwd, 'src') });
    expect(rulesOf(await call('audit', { action: 'run', path: serverCwd, indexFunctions: false }))).toContain('solid/class-size');
  });

  it('a config stored with no project reaches another project\'s audit', async () => {
    await call('config', { action: 'set', analyzerName: 'solid', config: { maxMethodsPerClass: 2 }, rationale: SMALL_CLASSES });
    expect(rulesOf(await call('audit', { action: 'run', path: other, indexFunctions: false }))).toContain('solid/class-size');
  });

  describe('an audit call\'s inline analyzerConfigs are validated', () => {
    it('refuses a retired key on audit run, naming the live key', async () => {
      await expect(call('audit', { action: 'run', path: serverCwd, indexFunctions: false, analyzerConfigs: { solid: { classMethodsThreshold: 2 } } }))
        .rejects.toThrow(/classMethodsThreshold is not recognised — the live key is \\?"analyzerConfigs\.solid\.maxMethodsPerClass/);
    });

    it('refuses an unknown key on audit start before any job is created', async () => {
      const runs = async (): Promise<number> => {
        const db = CodeIndexDB.getInstance(undefined, serverCwd);
        await db.initialize();
        return (db.rawDb.prepare('SELECT COUNT(*) AS n FROM findings_ledger_runs').get() as { n: number }).n;
      };
      const before = await runs();
      await expect(call('audit', { action: 'start', path: serverCwd, analyzerConfigs: { solid: { maxMethodz: 2 } } }))
        .rejects.toThrow(/maxMethodz is not recognised and has no live equivalent/);
      expect(await runs()).toBe(before);
    });
  });

  describe('a project file\'s analyzerConfigs merge with stored and call configs', () => {
    /** Three methods: one six lines long, one with seven parameters (one over the default limit). */
    const LONG_METHOD = THREE_METHODS
      .replace('  /** Three. */\n  three(): number { return 3; }',
        '  /** Three. */\n  three(): number {\n    const a = 1;\n    const b = 2;\n    const c = 3;\n    return a + b + c;\n  }')
      .replace('  /** Two. */\n  two(): number { return 2; }',
        '  /** Two. */\n  two(a: number, b: number, c: number, d: number, e: number, f: number, g: number): number { return a + b + c + d + e + f + g; }');
    const filed = (): Promise<string> => writeProject(project('filed', {
      '.codeauditor.json': JSON.stringify({
        analyzerConfigs: { solid: { maxMethodsPerClass: 2 } },
        rationales: { 'solid.maxMethodsPerClass': SMALL_CLASSES, 'solid.maxLinesPerMethod': 'short methods in this test' },
      }),
      'src/counter.ts': LONG_METHOD,
    }), 'ca-mcp-filed-');

    it('keeps the file\'s solid threshold when a global DRY config is stored', async () => {
      const root = await filed();
      try {
        await call('config', { action: 'set', analyzerName: 'dry', config: { minLineThreshold: 25 }, rationale: 'long blocks only in this test' });
        expect(rulesOf(await call('audit', { action: 'run', path: root, indexFunctions: false }))).toContain('solid/class-size');
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('applies the file\'s solid key and the call\'s other solid key together', async () => {
      const root = await filed();
      try {
        const rules = rulesOf(await call('audit', { action: 'run', path: root, indexFunctions: false, analyzerConfigs: { solid: { maxLinesPerMethod: 4 } } }));
        expect(rules).toContain('solid/class-size');
        expect(rules.some((r) => r.endsWith('function-length'))).toBe(true);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('applies a stored solid key and the call\'s other solid key together', async () => {
      const root = await filed();
      try {
        await call('config', { action: 'set', analyzerName: 'solid', config: { maxParametersPerMethod: 9 }, rationale: 'wide signatures in this test', projectPath: root });
        const rules = rulesOf(await call('audit', { action: 'run', path: root, indexFunctions: false, analyzerConfigs: { solid: { maxLinesPerMethod: 4 } } }));
        expect(rules).toContain('solid/class-size');
        expect(rules.some((r) => r.endsWith('function-length'))).toBe(true);
        expect(rules.some((r) => r.endsWith('parameter-count'))).toBe(false);
      } finally {
        await call('config', { action: 'reset', projectPath: root });
        await rm(root, { recursive: true, force: true });
      }
    });
  });

});

describe('indexes, audit jobs and search work on the project a call names', () => {
  describe('the index tool works on the project it names', () => {
    /** The functions an index holds, by name. */
    const indexed = async (root: string): Promise<string[]> => {
      const db = CodeIndexDB.getInstance(undefined, root);
      await db.initialize();
      return (await db.functionIndex.getAllFunctions()).map((f) => f.name).sort();
    };

    it('syncs projectPath, or a path inside it, into that project\'s index only', async () => {
      const root = await writeProject(project('synced', { 'src/s.ts': '/** Sync me. */\nexport function syncMe(): number { return 1; }\n' }), 'ca-mcp-sync-');
      try {
        const cwdBefore = await indexed(serverCwd);
        await call('index', { action: 'sync', projectPath: root });
        expect(await indexed(root)).toContain('syncMe');
        await call('index', { action: 'reset', projectPath: root });
        await call('index', { action: 'sync', path: join(root, 'src') });
        expect(await indexed(root)).toContain('syncMe');
        expect(await indexed(serverCwd)).toEqual(cwdBefore);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    it('reports status and resets only the index projectPath names', async () => {
      const root = await writeProject(project('reset', { 'src/r.ts': '/** Reset me. */\nexport function resetMe(): number { return 1; }\n' }), 'ca-mcp-reset-');
      try {
        await call('index', { action: 'sync' });
        await call('index', { action: 'sync', path: root });
        const cwdCount = (await call('index', { action: 'status' })).functionCount as number;
        expect(cwdCount).toBeGreaterThan(0);
        expect((await call('index', { action: 'status', projectPath: root })).functionCount).toBe((await indexed(root)).length);
        await call('index', { action: 'reset', projectPath: root });
        expect((await call('index', { action: 'status', projectPath: root })).functionCount).toBe(0);
        expect((await call('index', { action: 'status' })).functionCount).toBe(cwdCount);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  it('opening another project\'s index leaves the one in use open', async () => {
    const inUse = CodeIndexDB.getInstance(undefined, serverCwd);
    await inUse.initialize();
    const before = await inUse.functionIndex.getFunctionCount();
    await CodeIndexDB.getInstance(undefined, other).initialize();
    expect(await inUse.functionIndex.getFunctionCount()).toBe(before);
  });

  it('an audit job on one project survives calls that name another, and its status and results are found', async () => {
    const started = await call('audit', { action: 'start', path: serverCwd, generateCodeMap: false });
    const jobId = started.jobId as string;
    // Calls naming the other project while the job runs on this one.
    await call('search', { action: 'query', query: 'c', projectPath: other });
    await call('index', { action: 'status', projectPath: other });
    const status = await vi.waitFor(async () => {
      await call('index', { action: 'status', projectPath: other });
      const polled = await call('audit', { action: 'status', jobId });
      if (polled.status !== 'completed' && polled.status !== 'failed') throw new Error(`job still ${String(polled.status)}`);
      return polled;
    }, { timeout: 30_000, interval: 50 });
    expect(status.error ?? null).toBeNull();
    expect(status.status).toBe('completed');
    await call('index', { action: 'status', projectPath: other });
    const page = await call('audit', { action: 'results', resultId: status.resultId as string });
    expect(page.violations).toBeDefined();
  }, 60_000);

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
