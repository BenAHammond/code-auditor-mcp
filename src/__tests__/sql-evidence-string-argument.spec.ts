/**
 * Card `a-string-argument-is-not-sql-unless-it-parses-as-sql`. A string argument
 * is SQL evidence only when it parses as a SQL statement, or fails to parse but
 * leads with a SQL statement keyword. Any other string (`headers.get("set-cookie")`,
 * `parts.join(",")`, `ctx.scoped("x")`) is not evidence. Such a call is decided
 * on receiver evidence alone, and is never reported as an unproven DB receiver
 * or as dialect-undetermined SQL. SQL the parser rejects on a real handle is
 * still reported, and parsed SQL still credits its receiver as a handle.
 *
 * The three `describe` blocks are the card's three criteria, by name.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { createAuditRunner } from '../auditRunner.js';
import { classifySqlEvidence, isSqlEvidence, leadsWithSqlStatementKeyword } from '../languages/sql/sqlAst.js';
import { identifyHandle, admitsDbCallSite } from '../languages/provenance/handleIdentification.js';
import type { CoverageDiagnostic } from '../types.js';
import type { RootResolutionEnv } from '../core/provenance/rootClassification.js';

/** Resolution facts where `root` is an un-annotated parameter: declaration-
 *  resolution abstains (`unproven`), so the SQL argument decides. */
function parameterFacts(root: string): Parameters<typeof identifyHandle>[1] {
  const env = { provenance: new Map(), bindings: new Map([[root, { kind: 'parameter' }]]), adapter: undefined, sourceCode: '' } as unknown as RootResolutionEnv;
  return { imports: new Map(), typeAnnotations: new Map(), bindings: new Map(), withinFileProvenance: new Map(), sqlDialect: null, resolution: { dialect: 'file-scoped', env } };
}

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** The mcp-task-board shapes: a D1 `Env` declared in a sibling file (so `env.DB`
 *  is an unproven receiver), real SQLite the parser rejects, and the non-SQL
 *  string calls that used to be reported. */
const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'sql-evidence-fixture', version: '1.0.0', type: 'module' }),
  'src/types.ts': `export interface Env {\n  DB: D1Database;\n}\n`,
  'src/sessions.ts': [
    `import type { Env } from "./types";`,
    ``,
    `export async function touch(env: Env, name: string, session: string, at: number) {`,
    `  await env.DB.prepare(`,
    `    "INSERT INTO agent_sessions (name, session, last_seen) VALUES (?, ?, ?) ON CONFLICT (name, session) DO UPDATE SET last_seen = excluded.last_seen",`,
    `  ).bind(name, session, at).run();`,
    `  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_sessions WHERE name = ? AND session <> ? AND last_seen > ?").bind(name, session, at).first();`,
    `  return row;`,
    `}`,
    ``,
  ].join('\n'),
  'src/flows.ts': [
    `export async function flow(ctx, res, parts, page) {`,
    `  const card = ctx.scoped("either-arm");`,
    `  const back = ctx.scoped("returning-card");`,
    `  await ctx.hub.rawCall("task", { action: "create" });`,
    `  const cookie = res.headers.get("set-cookie");`,
    `  const joined = parts.join(",");`,
    `  const has = joined.includes("looks like it names an alternative");`,
    `  await page.waitForLoadState("load");`,
    `  ctx.warnings.push(\`project "\${card}" already exists\`);`,
    `  return [card, back, cookie, has];`,
    `}`,
    ``,
  ].join('\n'),
};

/** The lines of src/flows.ts that carry a non-SQL string argument. */
const NON_SQL_LINES = [2, 3, 4, 5, 6, 7, 8, 9];

let schemaDiagnostics: (CoverageDiagnostic & { file?: string; line?: number })[] = [];

beforeAll(async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ca-sql-evidence-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false } as any).run();
    const diagnostics = ((result.metadata as any)?.diagnostics ?? []) as any[];
    schemaDiagnostics = diagnostics
      .filter((d) => d.kind === 'cannot-fire' && d.analyzerName === 'schema')
      .map((d) => ({ ...d, file: typeof d.file === 'string' ? d.file.slice(tmp.length + 1) : d.file }));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

function at(file: string, cause: string): number[] {
  return schemaDiagnostics
    .filter((d) => d.file === file && d.details?.cause === cause)
    .map((d) => d.line as number)
    .sort((a, b) => a - b);
}

describe('Non-SQL string argument', () => {
  it('no unproven-receiver cannot-fire diagnostic names a non-SQL string call', () => {
    expect(at('src/flows.ts', 'unproven-receiver')).toEqual([]);
  });

  it('no dialect-undetermined cannot-fire diagnostic names a non-SQL string call', () => {
    expect(at('src/flows.ts', 'dialect-undetermined')).toEqual([]);
    expect(at('src/flows.ts', 'parse-failure')).toEqual([]);
  });

  it('the strings themselves are not SQL evidence', () => {
    for (const s of ['set-cookie', ',', 'load', 'either-arm', 'returning-card', 'task', 'update', 'delete',
      'commit "abc" is not a git object id', 'update-card', 'create_task', 'project "x" already exists']) {
      expect(classifySqlEvidence(s, 'sqlite').kind, s).toBe('not-sql');
      expect(isSqlEvidence(s, 'sqlite'), s).toBe(false);
    }
  });

  it('a call carrying one is decided on receiver evidence alone', () => {
    // `ctx` is an un-annotated parameter: unproven by declaration-resolution, and
    // the string no longer contributes a parse-failure cause to the verdict.
    const verdict = identifyHandle(
      { format: 'typescript', root: 'ctx', receiver: 'ctx', method: 'scoped', sqlArgument: 'either-arm', thisField: false },
      parameterFacts('ctx'),
    );
    expect(verdict.kind).toBe('unproven');
    if (verdict.kind === 'unproven') expect(verdict.reason).not.toContain('could not parse');
    // Not parsed as SQL even on a proven handle: `"low"` is not that call's SQL.
    expect(admitsDbCallSite({ kind: 'handle', via: 'declaration-resolution' }, 'low', null)).toBe(false);
    expect(admitsDbCallSite({ kind: 'unproven', reason: 'x' }, 'set-cookie', null)).toBe(false);
  });
});

describe('Real SQL the parser rejects', () => {
  it('the D1 upsert and the `<>` query are still reported as unproven-receiver cannot-fire', () => {
    expect(at('src/sessions.ts', 'unproven-receiver')).toEqual([4, 7]);
    const upsert = schemaDiagnostics.find((d) => d.file === 'src/sessions.ts' && d.line === 4 && d.details?.cause === 'unproven-receiver');
    expect(upsert?.message).toContain('could not parse the SQL argument');
  });

  it('their SQL is still reported unreadable, naming the parse failure', () => {
    const unreadable = schemaDiagnostics.filter(
      (d) => d.file === 'src/sessions.ts' && (d.details?.cause === 'dialect-undetermined' || d.details?.cause === 'parse-failure'),
    );
    expect(unreadable.map((d) => d.line).sort()).toEqual([4, 7]);
    for (const d of unreadable) expect(String(d.details?.reason)).toContain('does not parse');
  });

  it('keyword-led SQL the grammar rejects is SQL evidence', () => {
    const upsert = 'INSERT INTO agent_sessions (name, session, last_seen) VALUES (?, ?, ?) ON CONFLICT (name, session) DO UPDATE SET last_seen = excluded.last_seen';
    for (const s of [upsert, '  -- leading comment\n  SELECT n FROM t WHERE a <> ?', '/* c */ with x as (select 1) select * from x', 'VACUUM', 'analyze;']) {
      expect(leadsWithSqlStatementKeyword(s), s).toBe(true);
      expect(isSqlEvidence(s, 'sqlite'), s).toBe(true);
    }
    expect(admitsDbCallSite({ kind: 'unproven', reason: 'x' }, upsert, null)).toBe(true);
    expect(admitsDbCallSite({ kind: 'not-handle', via: 'declaration-resolution', conclusive: true }, upsert, null)).toBe(false);
  });
});

describe('Parsed SQL unchanged', () => {
  it('a parsed data-access statement credits its receiver as a handle via the SQL argument', () => {
    for (const sql of ['SELECT id FROM users WHERE id = ?', 'UPDATE tasks SET state = ? WHERE id = ?', 'COMMIT']) {
      expect(classifySqlEvidence(sql, 'sqlite').kind, sql).toBe('parsed');
      const verdict = identifyHandle(
        { format: 'typescript', root: 'conn', receiver: 'conn', method: 'query', sqlArgument: sql, thisField: false },
        parameterFacts('conn'),
      );
      expect(verdict, sql).toEqual({ kind: 'handle', via: 'sql-argument' });
    }
  });

  it('a non-SQL call site does not stop the real SQL beside it from being read', () => {
    // Exactly the two real sites, nothing else, across the whole fixture.
    expect(schemaDiagnostics.filter((d) => d.details?.cause === 'unproven-receiver').map((d) => `${d.file}:${d.line}`).sort())
      .toEqual(['src/sessions.ts:4', 'src/sessions.ts:7']);
    expect(NON_SQL_LINES.some((l) => schemaDiagnostics.some((d) => d.file === 'src/flows.ts' && d.line === l))).toBe(false);
  });
});
