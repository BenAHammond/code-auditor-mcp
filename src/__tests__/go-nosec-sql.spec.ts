/**
 * gosec's `#nosec` is the Go ecosystem's record of a reviewed SQL splice
 * (G201: SQL built with a format string; G202: SQL built by concatenation).
 * dynamic-sql-construction and sql-injection-risk mirror those two rules, so a
 * `#nosec` that covers them — bare, or listing G201 or G202, with or without a
 * `-- reason` — or a `//nolint:gosec`, on the statement or the comment line
 * above it, is not reported again. gosec reports G202 where the SQL is built,
 * so a `#nosec` above `q := "…" + t` covers the call that later runs `q`.
 * A `#nosec` listing only other rules does not cover them.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { parseFile } from '../languages/adapterBridge.js';
import { checkSQLInjection } from '../analyzers/universal/schema/codeAnalysis.js';
import { buildDataAccessCalls } from '../phase/runner.js';
import { sqlInjectionRules } from '../phase/rules/dataAccess.js';
import type { Finding } from '../phase/types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const FILE = '/app/store/load.go';
const HEADER = ['package store', '', 'import ("context"; "database/sql")', ''];
const RETURN_ERR = '\treturn err';

/** dynamic-sql-construction lines for one Go file (SQL built inline in the call). */
function dynamicSqlLines(body: string[]): number[] {
  const source = [...HEADER, ...body].join('\n');
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(FILE);
  const ast = parseFile(FILE, source);
  if (!adapter || !ast) throw new Error('no Go adapter');
  return checkSQLInjection(ast, adapter, source).map((v) => v.line ?? 0);
}

/** sql-injection-risk findings for one Go file. */
async function injectionFindings(body: string[]): Promise<Finding[]> {
  const source = [...HEADER, ...body].join('\n');
  const produced = await buildDataAccessCalls([{ path: FILE, content: source }], 'postgresql');
  const rule = sqlInjectionRules.find((r) => r.id === 'sql-injection-risk');
  if (!rule) throw new Error('sql-injection-risk is not registered');
  return [...rule.analyze({ facts: { 'data-access-calls': produced, 'lua-sql-calls': [] }, formats: ['go'] as const, thresholds: {} })];
}

/** A call that splices a caller value into SQL text inline, under `comment`. */
function inlineSplice(comment: string | null): string[] {
  return [
    'func Count(ctx context.Context, db *sql.DB, table string) error {',
    ...(comment === null ? [] : [`\t${comment}`]),
    '\t_, err := db.ExecContext(ctx, "DELETE FROM "+table+" WHERE id = $1", 1)',
    RETURN_ERR,
    '}',
  ];
}

/** SQL built into a variable by concatenation, then run, with `comment` above the build. */
function builtThenRun(comment: string | null): string[] {
  return [
    'func Load(ctx context.Context, tx *sql.Tx, target, name string) error {',
    ...(comment === null ? [] : [`\t${comment}`]),
    '\tinsert := `INSERT INTO ` + target + ` SELECT * FROM ` + name',
    '\t_, err := tx.ExecContext(ctx, insert)',
    RETURN_ERR,
    '}',
  ];
}

describe('Go SQL-construction findings honour a reviewed #nosec', () => {
  it('control: an unannotated inline splice is reported', () => {
    expect(dynamicSqlLines(inlineSplice(null))).toHaveLength(1);
  });

  it('a #nosec G202 with a reason on the line above clears the inline splice', () => {
    expect(dynamicSqlLines(inlineSplice('// #nosec G202 -- table comes from an allowlist'))).toEqual([]);
  });

  it('a bare #nosec and a //nolint:gosec each clear it too', () => {
    expect(dynamicSqlLines(inlineSplice('// #nosec'))).toEqual([]);
    expect(dynamicSqlLines(inlineSplice('//nolint:gosec // table comes from an allowlist'))).toEqual([]);
  });

  it('a #nosec listing only another rule does not', () => {
    expect(dynamicSqlLines(inlineSplice('// #nosec G104 -- unrelated'))).toHaveLength(1);
  });

  it('control: SQL built into a variable and run is reported', async () => {
    expect((await injectionFindings(builtThenRun(null))).length).toBeGreaterThan(0);
  });

  it('a #nosec G202 above the statement that builds the SQL clears the call that runs it', async () => {
    expect(await injectionFindings(builtThenRun('// #nosec G202 -- target is allowlisted; name is generated'))).toEqual([]);
  });

  it('a #nosec G104 above the build does not', async () => {
    expect((await injectionFindings(builtThenRun('// #nosec G104 -- unrelated'))).length).toBeGreaterThan(0);
  });

  it('a #nosec above a multi-line build covers a value on its second line', async () => {
    const body = (comment: string | null) => [
      'func Load(ctx context.Context, tx *sql.Tx, target string) error {',
      ...(comment === null ? [] : [`\t${comment}`]),
      '\tinsert := `INSERT INTO ` +',
      '\t\ttarget + ` SELECT 1`',
      '\t_, err := tx.ExecContext(ctx, insert)',
      RETURN_ERR,
      '}',
    ];
    expect((await injectionFindings(body(null))).length).toBeGreaterThan(0);
    expect(await injectionFindings(body('// #nosec G202 -- target is allowlisted'))).toEqual([]);
  });
});
