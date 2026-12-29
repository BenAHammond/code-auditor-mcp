/**
 * The MCP server, end to end over the protocol: the real server (every tool
 * registered, its request handlers wired) connected to the SDK's own client
 * through the SDK's in-memory transport. Calls go through the same path an agent
 * uses: list tools, then call them.
 * - Every tool is listed with an `action` enum in its input schema.
 * - An unknown tool, or an unknown action, comes back as an error naming what
 *   exists.
 * - An agent's audit-to-tasks flow: `tasks from_audit` before any audit says to
 *   run one; `audit run` stores the result; `from_audit` turns the blocking
 *   findings into tasks (priority by severity, a stable fingerprint, path globs),
 *   and running it again skips what open tasks already cover.
 * - `guide get` returns workflows whose recommended `config set` steps are
 *   accepted by the `config` tool itself.
 *
 * Integration suite: in process, on the in-memory filesystem.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath, symlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../../mcp.js';

let project: string;
let client: Client;

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };
/** A task as `tasks from_audit` returns it (the fields asserted here). */
type AuditTask = { title: string; description: string; relatedFiles: string[]; priority: string; source: string; fingerprint: string };
/** The JSON payloads the asserted tool calls return. */
type Body = {
  success?: boolean;
  error?: string;
  validActions?: Array<{ action: string }>;
  tasks?: AuditTask[];
  created?: number;
  skipped?: number;
  workflows?: Record<string, { steps: Array<{ tool: string; parameters?: Record<string, unknown> }> }>;
};

/** Call a tool and parse its JSON text payload. */
async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; body: Body }> {
  const res = (await client.callTool({ name, arguments: args })) as ToolResult;
  return { isError: !!res.isError, body: JSON.parse(res.content[0].text) };
}

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'mcp-e2e', version: '1.0.0', main: 'src/index.ts' }),
  '.codeauditor.json': JSON.stringify({
    rules: [{ id: 'no-lodash', kind: 'import-ban', severity: 'critical', module: 'lodash', message: 'Use the standard library' }],
  }),
  'src/index.ts': "import { halves } from './bad.js';\nimport { thirds } from './other/also.js';\n\n/** Splits a list two ways. */\nexport function both(xs: number[]): number {\n  return halves(xs).length + thirds(xs).length;\n}\n",
  'src/bad.ts': "import { chunk } from 'lodash';\n\n/** Splits a list in two. */\nexport function halves(xs: number[]): number[][] {\n  return chunk(xs, 2);\n}\n",
  'src/other/also.ts': "import { chunk } from 'lodash';\n\n/** Splits a list in three. */\nexport function thirds(xs: number[]): number[][] {\n  return chunk(xs, 3);\n}\n",
};

describe('the MCP server over the protocol', () => {
  beforeAll(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'ca-mcp-')));
    for (const [rel, text] of Object.entries(FILES)) {
      await mkdir(join(project, rel, '..'), { recursive: true });
      await writeFile(join(project, rel), text);
    }
    const { server } = createMcpServer();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    client = new Client({ name: 'e2e', version: '1.0.0' });
    await client.connect(clientSide);
  }, 60_000);

  afterAll(async () => {
    await client?.close();
    await rm(project, { recursive: true, force: true });
  });

  it('lists every tool, each with an action enum', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['audit', 'code_map', 'config', 'guide', 'index', 'search', 'tasks', 'telemetry']);
    for (const t of tools) {
      const action = (t.inputSchema.properties as Record<string, { enum?: string[] }>).action;
      expect(action?.enum?.length, t.name).toBeGreaterThan(0);
    }
    const tasks = tools.find((t) => t.name === 'tasks');
    expect((tasks?.inputSchema.properties as Record<string, { enum: string[] }>).action.enum).toContain('from_audit');
  });

  it('an unknown tool or action is an error naming what exists', async () => {
    const tool = await call('no_such_tool', {});
    expect(tool.isError).toBe(true);
    expect(tool.body.error).toMatch(/Unknown tool: "no_such_tool"\. Available tools: .*tasks/);

    const action = await call('tasks', { action: 'explode' });
    expect(action.isError).toBe(true);
    expect(action.body.validActions?.map((a) => a.action)).toContain('from_audit');
  });

  it('from_audit before any audit says to run one', async () => {
    const { body } = await call('tasks', { action: 'from_audit', projectPath: project });
    expect(body).toMatchObject({ success: false, error: expect.stringMatching(/No audit results found\. Run an audit first/) });
  });

  it('audit, then from_audit turns blocking findings into tasks, filtered by path and deduplicated', async () => {
    const audit = await call('audit', { action: 'run', path: project });
    expect(audit.isError).toBe(false);

    const lodash = (tasks: AuditTask[] = []) => tasks.filter((t) => /no-lodash/.test(`${t.title} ${t.description}`));

    const scoped = await call('tasks', { action: 'from_audit', projectPath: project, paths: ['src/other/**'] });
    expect(scoped.body.success).toBe(true);
    const scopedLodash = lodash(scoped.body.tasks);
    expect(scopedLodash.map((t) => t.relatedFiles)).toEqual([['src/other/also.ts']]);
    expect(scopedLodash[0]).toMatchObject({ priority: 'high', source: 'audit' });
    expect(scopedLodash[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);

    const all = await call('tasks', { action: 'from_audit', projectPath: project });
    expect(lodash(all.body.tasks).map((t) => t.relatedFiles)).toEqual([['src/bad.ts']]);
    expect(all.body.skipped).toBeGreaterThanOrEqual(1);

    const again = await call('tasks', { action: 'from_audit', projectPath: project });
    expect(again.body.created).toBe(0);
    expect(again.body.skipped).toBe(scoped.body.created + all.body.created);
  }, 120_000);

  // A file path audits that file alone, from its project's root so the project's config applies;
  // taken as the project root itself it would discover no files and report a clean empty run.
  /** Audit one file through `action` and parse the reply; `root` is the project directory as spelled. */
  async function auditFile(action: 'run' | 'health', root = project): Promise<{
    summary?: { totalFiles: number };
    metrics?: { filesAnalyzed: number };
    violations?: Record<string, { violations?: Array<{ file: string; rule?: string }> }>;
  }> {
    const res = (await client.callTool({ name: 'audit', arguments: { action, path: join(root, 'src/bad.ts'), indexFunctions: false, generateCodeMap: false } })) as ToolResult;
    expect(res.isError).toBeFalsy();
    return JSON.parse(res.content[0].text);
  }

  it('audit run of one file audits that file alone, under the project config', async () => {
    const body = await auditFile('run');
    expect(body.summary?.totalFiles).toBe(1);
    const found = Object.values(body.violations ?? {}).flatMap((a) => a.violations ?? []);
    // The project's .codeauditor.json applies: the file is audited from the project root.
    expect(found.filter((v) => v.rule === 'no-lodash').map((v) => v.file.replace(/.*\/src\//, 'src/'))).toEqual(['src/bad.ts']);
  });

  it('audit health of one file audits that file alone', async () => {
    expect((await auditFile('health')).metrics?.filesAnalyzed).toBe(1);
  });

  // The project root resolves links (macOS /tmp is /private/tmp): the file must be named the same way.
  it('audit health of one file named through a symlinked directory audits that file', async () => {
    const link = join(await realpath(await mkdtemp(join(tmpdir(), 'ca-mcp-link-'))), 'project');
    await symlink(project, link);
    expect((await auditFile('health', link)).metrics?.filesAnalyzed).toBe(1);
  });

  // A file that is itself a link is audited as the file it names (discovery never yields the link's path).
  it('audit health of a file that is itself a link audits the file it names', async () => {
    const other = await realpath(await mkdtemp(join(tmpdir(), 'ca-mcp-filelink-')));
    await mkdir(join(other, 'src'));
    await symlink(join(project, 'src/bad.ts'), join(other, 'src/bad.ts'));
    expect((await auditFile('health', other)).metrics?.filesAnalyzed).toBe(1);
  });

  it('the guide\'s recommended config steps are accepted by the config tool', async () => {
    const { body } = await call('guide', { action: 'get' });
    const steps = Object.values(body.workflows ?? {})
      .flatMap((w) => w.steps)
      .filter((s) => s.tool === 'config' && s.parameters?.action === 'set');
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) {
      const res = await call('config', { ...step.parameters, projectPath: project });
      expect(res.isError, JSON.stringify(step.parameters)).toBe(false);
      expect(res.body.success, JSON.stringify(res.body)).not.toBe(false);
    }
    // What was set for this project reads back from this project's config.
    const last = steps[steps.length - 1].parameters as { analyzerName: string; config: Record<string, unknown> };
    const got = await call('config', { action: 'get', projectPath: project, analyzerName: last.analyzerName });
    expect(JSON.stringify(got.body)).toContain(JSON.stringify(Object.entries(last.config)[0][1]));
    const elsewhere = await call('config', { action: 'get', analyzerName: last.analyzerName });
    expect(JSON.stringify(elsewhere.body)).not.toContain(Object.keys(last.config)[0]);

    const refused = await call('config', { action: 'set', projectPath: project, analyzerName: 'solid', config: { maxUnrelatedResponsibilities: 3 } });
    expect(JSON.stringify(refused.body)).toContain('maxUnrelatedResponsibilities');
    expect(refused.isError || refused.body.success === false).toBe(true);
  }, 60_000);
});
