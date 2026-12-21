/**
 * Card `a-local-constant-lookup-lands-on-a-sibling-functions-binding`. The TS
 * adapter's `resolveLocalConstant` resolves a use to the binding it reads —
 * lexical scoping — not to the first same-named declarator anywhere in the
 * enclosing function or file. A use whose visible binding is a for-of
 * destructuring, a parameter or another binding the lookup cannot read is
 * unresolvable (null), even when another function declares a `const` of the
 * same name. The recall-protocol shape is src/lib/admin-asset-rehost-map.ts:147
 * (`for (const { label, sql } of SEED_INSERTS) await db.prepare(sql).run();`
 * resolved to `applyScalar`'s `const sql` at line 243).
 *
 * The first `describe` is the card's criterion, by name; the second pins the
 * lookup's scoping for every resolveLocalConstant consumer.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { parseFile } from '../languages/adapterBridge.js';
import type { LanguageAdapter, ASTNode } from '../languages/types.js';
import { buildProvenanceContext } from '../languages/provenance/provenance.js';
import { findTableReferences } from '../analyzers/universal/schema/codeAnalysis.js';
import { DEFAULT_SCHEMA_CONFIG } from '../analyzers/universal/schema/config.js';
import { createAuditRunner } from '../auditRunner.js';

let adapter: LanguageAdapter;

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  adapter = LanguageRegistry.getInstance().getAdapterForFile('x.ts')!;
}, 30_000);

const SEEDED = [
  `const SEEDS = loadSeeds();`,
  `export async function f(db: D1Database) {`,
  `  for (const { sql } of SEEDS) await db.prepare(sql).run();`,
  `}`,
  `export async function g(db: D1Database) {`,
  `  const sql = "SELECT a FROM other_t";`,
  `  return sql.length;`,
  `}`,
  ``,
].join('\n');
const F_PREPARE_LINE = 3;

describe('Sibling binding of the same name', () => {
  let unresolved: { file: string; line: number; identifier: string }[] = [];

  beforeAll(async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'ca-lexical-const-'));
    try {
      await writeFile(
        join(tmp, 'package.json'),
        JSON.stringify({ name: 'lexical-const', version: '1.0.0', type: 'module', devDependencies: { '@cloudflare/workers-types': '^4.0.0' } }),
      );
      await mkdir(join(tmp, 'src'), { recursive: true });
      await writeFile(join(tmp, 'src/seeded.ts'), SEEDED);
      const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false } as any).run();
      unresolved = (((result.metadata as any)?.diagnostics ?? []) as any[])
        .filter((d) => d.kind === 'unresolved-query' && typeof d.file === 'string')
        .map((d) => ({ file: (d.file as string).slice(tmp.length + 1), line: d.line as number, identifier: d.details?.identifier as string }));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 120_000);

  it("one unresolved-query names f's prepare call, naming 'sql'", () => {
    expect(unresolved).toEqual([{ file: 'src/seeded.ts', line: F_PREPARE_LINE, identifier: 'sql' }]);
  });

  it("no table reference to other_t is recorded at f's prepare call", () => {
    // The same shape on an in-file proven handle, so the file-local producer
    // admits the call without the project's workers-types evidence.
    const src = [`import Database from 'better-sqlite3';`, `const db = new Database(':memory:');`, SEEDED.replace(/db: D1Database/g, '')].join('\n');
    const line = F_PREPARE_LINE + 2;
    const ast = parseFile('/fixture/seeded.ts', src)!;
    try {
      const provenanceContext = buildProvenanceContext(ast, adapter, src, {
        mode: 'hybrid',
        dbBindingNames: DEFAULT_SCHEMA_CONFIG.dbBindingNames,
        dbWrapperNames: DEFAULT_SCHEMA_CONFIG.dbWrapperNames,
        sqlDialect: 'sqlite',
      });
      const result = findTableReferences(ast, adapter, src, {
        config: { ...DEFAULT_SCHEMA_CONFIG, sqlDialect: 'sqlite' },
        provenanceContext,
      });
      expect(result.references.filter((r: any) => r.table === 'other_t')).toEqual([]);
      expect(result.unresolved.map((u) => [u.identifier, u.location.line])).toEqual([['sql', line]]);
    } finally {
      ast.dispose?.();
    }
  });
});

/** resolveLocalConstant on the `nth` identifier `name` on `line` of `src`. */
function resolveAt(src: string, name: string, line: number, nth = 0) {
  const ast = parseFile('/fixture/scope.ts', src)!;
  try {
    const uses = adapter.findNodes(ast, {
      custom: (n: ASTNode) => n.type === 'identifier' && n.location.start.line === line && adapter.getNodeText(n, src) === name,
    });
    const use = uses[nth];
    if (!use) throw new Error(`no identifier ${name} on line ${line}`);
    const r = adapter.resolveLocalConstant!(use, ast, src);
    return r ? { initText: r.initText, declLine: r.declLine, isStatic: r.isStatic } : null;
  } finally {
    ast.dispose?.();
  }
}

/** Fixture lines several cases share. */
const F_OF_C = 'function f(c: boolean) {';
const F_OF_NOTHING = 'function f() {';
const RETURN_S = '  return run(s);';

describe('resolveLocalConstant reads the binding the use sees', () => {
  it('a same-named const in a sibling function is not the value of a for-of destructuring', () => {
    expect(resolveAt(SEEDED, 'sql', F_PREPARE_LINE)).toBeNull();
  });

  it('a same-named const in a sibling function is not the value of a parameter', () => {
    const src = [
      `function f(sql: string) { return run(sql); }`,
      `function g() { const sql = "SELECT 1"; return sql; }`,
    ].join('\n');
    expect(resolveAt(src, 'sql', 1, 1)).toBeNull();
  });

  it('a parameter shadows a module-level const of its name', () => {
    const src = [`const sql = "SELECT 1";`, `function f(sql: string) { return run(sql); }`].join('\n');
    expect(resolveAt(src, 'sql', 2, 1)).toBeNull();
  });

  it('a const in an inner block the use is not in is not seen', () => {
    const src = [
      F_OF_C,
      `  if (c) { const s = "SELECT 1"; void s; }`,
      RETURN_S,
      `}`,
    ].join('\n');
    expect(resolveAt(src, 's', 3)).toBeNull();
  });

  it('a const in a nested callback is not seen from its enclosing function', () => {
    const src = [
      F_OF_NOTHING,
      `  const cb = () => { const s = "SELECT 1"; return s; };`,
      `  return run(s, cb);`,
      `}`,
    ].join('\n');
    expect(resolveAt(src, 's', 3)).toBeNull();
  });

  it('the innermost binding wins over an outer one', () => {
    const src = [
      `const s = "SELECT outer";`,
      F_OF_NOTHING,
      `  const s = "SELECT inner";`,
      RETURN_S,
      `}`,
    ].join('\n');
    expect(resolveAt(src, 's', 4)).toMatchObject({ initText: '"SELECT inner"', declLine: 3, isStatic: true });
  });

  it('a module-level const is still read from inside a function', () => {
    const src = [`const s = "SELECT 1";`, `function f() { return run(s); }`].join('\n');
    expect(resolveAt(src, 's', 2)).toMatchObject({ initText: '"SELECT 1"', declLine: 1, isStatic: true });
  });

  it('an enclosing block\'s const is read from an inner block', () => {
    const src = [
      F_OF_C,
      `  const s = "SELECT 1";`,
      `  if (c) { return run(s); }`,
      `}`,
    ].join('\n');
    expect(resolveAt(src, 's', 3)).toMatchObject({ initText: '"SELECT 1"', declLine: 2 });
  });

  it('a var is hoisted to its function from a nested block', () => {
    const src = [
      F_OF_C,
      `  if (c) { var s = "SELECT 1"; }`,
      RETURN_S,
      `}`,
    ].join('\n');
    expect(resolveAt(src, 's', 3)).toMatchObject({ initText: '"SELECT 1"', declLine: 2 });
  });

  it('a for-of loop variable over a static array is still traced through its iterable', () => {
    const src = [
      `const TABLES = ["a_t", "b_t"];`,
      F_OF_NOTHING,
      `  for (const t of TABLES) run(t);`,
      `}`,
      `function g() { const t = "x"; return t; }`,
    ].join('\n');
    expect(resolveAt(src, 't', 3, 1)).toMatchObject({ isStatic: true, declLine: 1 });
  });

  it('an imported name with no local binding is still the imported-constant sentinel', () => {
    const src = [`import { Q } from "./q.js";`, `function f() { return run(Q); }`].join('\n');
    expect(resolveAt(src, 'Q', 2)).toMatchObject({ initText: '__imported_constant__' });
  });

  it('a local binding shadows an import of the same name', () => {
    const src = [`import { Q } from "./q.js";`, `function f(Q: string) { return run(Q); }`].join('\n');
    expect(resolveAt(src, 'Q', 2, 1)).toBeNull();
  });
});
