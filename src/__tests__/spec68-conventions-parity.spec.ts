/**
 * Spec 68 §3.2 — parity: the migrated conventions rules reproduce the old
 * `UniversalConventionsAnalyzer`'s findings exactly.
 *
 * The conventions analyzer is the third index-backed analyzer migrated (after
 * styles and cross-domain): it never walked an AST, it queried the SQLite
 * `conventions` + `functions` + `function_calls` tables. So the parity test seeds
 * those tables in an in-memory `CodeIndexDB`, mines the conventions the legacy
 * path would (`mineConventions` over the raw handle), runs the legacy
 * `analyze(files, { indexHandle, exportsMap })`, then re-reads the *same* rows as
 * the `function-index` fact and reduces them through
 * `mineConventionsFromFunctionIndex` into the `mined-conventions` fact. The rule
 * half is what is pinned — same file, line, column, rule, severity — on the full
 * multiset, for the four domains the `function-index` (+ `export-form`) facts can
 * serve (usage-pair / error-handling / naming / export-shape).
 *
 * The producer half is pinned by construction: `mineConventions` (the legacy
 * miner) is now a thin wrapper over the same pure miners
 * `mineConventionsFromFunctionIndex` calls, so the two convention sets are
 * asserted equal before the rule comparison runs — the test fails on a mining
 * divergence, not just a detector divergence. `import-form` stays on the legacy
 * path (it reads the `imports` fact — a later fact kind — not `function-index`),
 * so the seed produces no such rows and the domain set is the four migrated
 * domains.
 *
 * `export-shape` reads `export-form`: the seed's `exportsMap` (the legacy
 * `getExports` input, `ExportInfo[]` per file) and `exportForms` (the phase
 * `export-form` fact) encode the same `(name, isDefault)` pairs, so both the DB
 * miner and the pure miner resolve the same form per exported function.
 *
 * Each domain is isolated in its own directory so the miners' per-directory
 * histograms cannot bleed across domains: `/p/pairs/` (usage-pair), `/p/errors/`
 * (error-handling), `/p/names/` (naming), `/p/shapes/` (export-shape). The
 * seeding order (functions by id, calls grouped by caller) keeps the pure
 * miners' exemplar tiebreak identical on both paths, since the array index in the
 * phase fact is a 1:1 bijection with the DB auto-increment id.
 */

import { detectErrorHandlingShape } from '../languages/readers/errorHandlingShape.js';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { UniversalConventionsAnalyzer } from '../analyzers/universal/UniversalConventionsAnalyzer.js';
import { CodeIndexDB } from '../codeIndexDB.js';
import { mineConventions } from '../conventions/conventionMiner.js';
import { mineConventionsFromFunctionIndex } from '../phase/conventionMining.js';
import { analyzeConventions } from '../phase/runner.js';
import type { MinedConvention } from '../phase/types.js';
import type { FunctionIndexFact } from '../facts/functionIndex.js';
import type { ExportFormFact } from '../facts/imports.js';
import type { ExportInfo } from '../languages/types.js';
import type { Convention, ConventionMiningConfig, Violation } from '../types.js';

let db: CodeIndexDB;

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  db = CodeIndexDB.getInstance(':memory:');
  await db.initialize();
}, 30_000);

beforeEach(() => {
  db.rawSql.exec('DELETE FROM function_calls');
  db.rawSql.exec('DELETE FROM functions');
  db.rawSql.exec('DELETE FROM conventions');
});

afterAll(async () => {
  await CodeIndexDB.getInstance().close();
});

/** Small thresholds so a compact fixture establishes and fires each domain. */
const CONFIG: ConventionMiningConfig = {
  minCorpus: 2,
  pairConfidence: 0.5,
  modeShare: 0.5,
  maxConventionsPerDomain: 200,
};

/** The identity tuple a parity test pins — file, line, column, rule, severity. */
function key(f: { file: string; line?: number; column?: number; rule: string; severity: string }): string {
  return `${f.file}:${f.line ?? 0}:${f.column ?? 0}:${f.rule}:${f.severity}`;
}

function insertFunction(opts: {
  name: string;
  filePath: string;
  line: number;
  body?: string | null;
  entityType?: string;
  componentType?: string | null;
  isExported?: boolean;
}): number {
  const res = db.rawSql.run(
    `INSERT INTO functions (name, file_path, line_number, body, language, entity_type, component_type, is_exported)
     VALUES (?, ?, ?, ?, 'typescript', ?, ?, ?)`,
    [
      opts.name,
      opts.filePath,
      opts.line,
      opts.body ?? null,
      opts.entityType ?? 'function',
      opts.componentType ?? null,
      opts.isExported ? 1 : 0,
    ],
  );
  return Number(res.lastInsertRowid);
}

function insertCall(callerId: number, calleeName: string): void {
  db.rawSql.run('INSERT INTO function_calls (caller_id, callee_name) VALUES (?, ?)', [callerId, calleeName]);
}

/** Project a legacy `Convention` onto the serializable `MinedConvention` fact. */
function toMinedConvention(c: Convention): MinedConvention {
  return {
    domain: c.domain,
    rule_id: c.rule_id,
    antecedent: c.antecedent,
    consequent: c.consequent,
    pattern: c.pattern,
    directory: c.directory,
    file_path: c.file_path,
    line: c.line,
    support: c.support,
    total_cases: c.total_cases,
    confidence: c.confidence,
    exemplar_file: c.exemplar_file,
    exemplar_line: c.exemplar_line,
    export_kind: c.export_kind ?? null,
  };
}

/** Insert mined conventions into the table the legacy analyzer queries. */
function insertConventions(conventions: Convention[]): void {
  const insert = db.rawDb.prepare(
    `INSERT INTO conventions
     (domain, rule_id, antecedent, consequent, pattern, directory,
      file_path, line, support, total_cases, confidence,
      exemplar_file, exemplar_line, export_kind, hash)
     VALUES (@domain, @rule_id, @antecedent, @consequent, @pattern,
             @directory, @file_path, @line, @support, @total_cases,
             @confidence, @exemplar_file, @exemplar_line, @export_kind, @hash)`,
  );
  for (const c of conventions) {
    insert.run({
      domain: c.domain,
      rule_id: c.rule_id,
      antecedent: c.antecedent ?? null,
      consequent: c.consequent ?? null,
      pattern: c.pattern ?? null,
      directory: c.directory ?? null,
      file_path: c.file_path ?? null,
      line: c.line ?? null,
      support: c.support,
      total_cases: c.total_cases,
      confidence: c.confidence,
      exemplar_file: c.exemplar_file ?? null,
      exemplar_line: c.exemplar_line ?? null,
      export_kind: (c as any).export_kind ?? null,
      hash: c.hash ?? null,
    });
  }
}

/** One seeded convention corpus: the per-rule anchors plus the export-form data
 *  the export-shape domain reads. `exportsMap` is the legacy `getExports`/config
 *  input (`ExportInfo[]` per file); `exportForms` is the phase `export-form` fact.
 *  They encode the same `(name, isDefault)` pairs so both paths mine identically. */
interface SeedResult {
  expected: Record<string, string[]>;
  exportsMap: Map<string, ExportInfo[]>;
  exportForms: ExportFormFact[];
}

/** A minimal `ExportInfo` — the detectors read only `name` + `isDefault`. */
function exportInfo(name: string, isDefault: boolean): ExportInfo {
  return { name, isDefault, location: { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } } };
}

/** Seed the four isolated domains and return the expected per-rule anchors. */
function seed(): SeedResult {
  // usage-pair: openDb → closeDb co-occur, f3 deviates. Index rows say who
  // calls whom, not which call acts on which value, so neither miner may treat
  // the pair as an obligation: both report nothing (callDischarges.spec.ts and
  // conventionMiner.spec.ts cover the pair that is one).
  const f1 = insertFunction({ name: 'f1', filePath: '/p/pairs/f1.ts', line: 10 });
  const f2 = insertFunction({ name: 'f2', filePath: '/p/pairs/f2.ts', line: 20 });
  const f3 = insertFunction({ name: 'f3', filePath: '/p/pairs/f3.ts', line: 30 });
  insertFunction({ name: 'openDb', filePath: '/p/pairs/openDb.ts', line: 40 });
  insertFunction({ name: 'closeDb', filePath: '/p/pairs/closeDb.ts', line: 50 });
  insertCall(f1, 'openDb'); insertCall(f1, 'closeDb');
  insertCall(f2, 'openDb'); insertCall(f2, 'closeDb');
  insertCall(f3, 'openDb');

  // error-handling: try-catch is dominant; e3 uses promise-catch.
  insertFunction({ name: 'e1', filePath: '/p/errors/e1.ts', line: 10, body: '{ try { a(); } catch (e) { b(); } }' });
  insertFunction({ name: 'e2', filePath: '/p/errors/e2.ts', line: 20, body: '{ try { c(); } catch (e) { d(); } }' });
  insertFunction({ name: 'e3', filePath: '/p/errors/e3.ts', line: 30, body: "{ return fetch('/x').catch((e) => null); }" });

  // naming: camelCase is dominant among function exports; GetThing deviates.
  insertFunction({ name: 'fetchUser', filePath: '/p/names/fetchUser.ts', line: 10, isExported: true });
  insertFunction({ name: 'getData', filePath: '/p/names/getData.ts', line: 20, isExported: true });
  insertFunction({ name: 'GetThing', filePath: '/p/names/GetThing.ts', line: 30, isExported: true });

  // export-shape: default export is dominant in /p/shapes/; s3 uses named.
  insertFunction({ name: 's1', filePath: '/p/shapes/s1.ts', line: 10, isExported: true });
  insertFunction({ name: 's2', filePath: '/p/shapes/s2.ts', line: 20, isExported: true });
  insertFunction({ name: 's3', filePath: '/p/shapes/s3.ts', line: 30, isExported: true });

  // Only /p/shapes/ files carry export-form data — the /p/names/ exports stay
  // form-less (mirrors the real pipeline: a file with no AST-extracted exports
  // contributes no export-shape row on either path).
  const exportsMap = new Map<string, ExportInfo[]>([
    ['/p/shapes/s1.ts', [exportInfo('s1', true)]],
    ['/p/shapes/s2.ts', [exportInfo('s2', true)]],
    ['/p/shapes/s3.ts', [exportInfo('s3', false)]],
  ]);
  const exportForms: ExportFormFact[] = [
    { file: '/p/shapes/s1.ts', name: 's1', isDefault: true },
    { file: '/p/shapes/s2.ts', name: 's2', isDefault: true },
    { file: '/p/shapes/s3.ts', name: 's3', isDefault: false },
  ];

  return {
    expected: {
      'conventions/usage-pair': [],
      'conventions/error-handling': ['/p/errors/e3.ts:30:1:conventions/error-handling:high'],
      'conventions/naming': ['/p/names/GetThing.ts:30:1:conventions/naming:high'],
      'conventions/export-shape': ['/p/shapes/s3.ts:30:1:conventions/export-shape:high'],
    },
    exportsMap,
    exportForms,
  };
}

/** Run the legacy analyzer and the new `analyzeConventions`, return per-rule multisets. */
async function parity(result: SeedResult): Promise<void> {
  const { expected, exportsMap, exportForms } = result;
  const getExports = (filePath: string) => exportsMap.get(filePath);

  // Legacy conventions, mined over the raw handle (the production path). The
  // `getExports` callback is the AST-extracted exports set — the same input the
  // phase `export-form` fact encodes.
  const legacyConventions = mineConventions(db.rawDb, CONFIG, undefined, undefined, getExports);
  insertConventions(legacyConventions);

  const analyzer = new UniversalConventionsAnalyzer();
  const legacy = await analyzer.analyze(['a.ts'], { indexHandle: db.indexHandle, exportsMap });

  // Re-read the SAME rows as the `function-index` fact (id order), and derive the
  // call set from the function_calls table in rowid order (grouped by caller).
  const funcRows = db.rawSql.query(
    'SELECT id, name, file_path, line_number, body, language, entity_type, component_type, is_exported FROM functions ORDER BY id',
  ) as Array<{
    id: number;
    name: string;
    file_path: string;
    line_number: number;
    body: string | null;
    language: string;
    entity_type: string;
    component_type: string | null;
    is_exported: number;
  }>;
  const idToIndex = new Map<number, number>(funcRows.map((r, i) => [r.id, i]));
  const facts: FunctionIndexFact[] = funcRows.map((r) => ({
    file: r.file_path,
    name: r.name,
    line: r.line_number,
    endLine: r.line_number,
    entityType: r.entity_type as FunctionIndexFact['entityType'],
    componentType: r.component_type,
    isExported: r.is_exported === 1,
    complexity: 0,
    body: r.body,
    errorHandlingShape: ['typescript', 'javascript', 'go'].includes(r.language) ? detectErrorHandlingShape(r.body, r.language) : null,
    functionCalls: [],
    usedImports: [],
    deferredReleases: [],
    callDischarges: [],
    language: r.language,
  }));
  const callRows = db.rawSql.query('SELECT caller_id, callee_name FROM function_calls') as Array<{
    caller_id: number;
    callee_name: string;
  }>;
  for (const cr of callRows) {
    facts[idToIndex.get(cr.caller_id)!].functionCalls.push(cr.callee_name);
  }

  const newConventions = mineConventionsFromFunctionIndex(facts, exportForms, [], CONFIG);

  // Producer parity: the two miners produce the same convention set.
  const legacyProjected = legacyConventions.map(toMinedConvention).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const newProjected = newConventions.map((c) => ({ ...c })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  expect(newProjected).toEqual(legacyProjected);

  const fresh = await analyzeConventions(facts, newConventions, exportForms, []);

  for (const ruleId of ['conventions/usage-pair', 'conventions/error-handling', 'conventions/naming', 'conventions/export-shape']) {
    const old = legacy.violations
      .filter((v: Violation) => v.rule === ruleId)
      .map((v: Violation) => key({ file: v.file, line: v.line, column: v.column, rule: v.rule, severity: v.severity }))
      .sort();
    const nu = fresh
      .filter((f) => f.ruleId === ruleId)
      .map((f) => key({ file: f.file, line: f.line, column: f.column, rule: f.ruleId, severity: f.severity }))
      .sort();
    expect(nu, `rule ${ruleId}`).toEqual(old);
    expect(nu, `rule ${ruleId} non-empty`).toEqual(expected[ruleId]);
  }
  // The promise-catch function among try-catch ones is told how to match them.
  if (expected['conventions/error-handling'].length > 0) {
    const errorHandling = fresh.find((f) => f.ruleId === 'conventions/error-handling');
    expect(errorHandling?.suggestion).toContain('await the call inside `try { … } catch (err) { … }`');
    expect(errorHandling?.suggestion).toContain('If the promise cannot be awaited here');
  }
}

describe('Spec 68 conventions parity (new analyze(ctx) === old UniversalConventionsAnalyzer)', () => {
  it('covers exactly the four function-index-servable conventions rules', async () => {
    const { expected } = seed();
    expect(Object.keys(expected).sort()).toEqual([
      'conventions/error-handling',
      'conventions/export-shape',
      'conventions/naming',
      'conventions/usage-pair',
    ]);
  });

  it('all four rules fire on their deviants and match the legacy multiset', async () => {
    await parity(seed());
  });

  it('usage-pair does not fire when every antecedent caller also calls the consequent', async () => {
    // No deviant: all openDb callers also call closeDb.
    const f1 = insertFunction({ name: 'f1', filePath: '/p/pairs/f1.ts', line: 10 });
    const f2 = insertFunction({ name: 'f2', filePath: '/p/pairs/f2.ts', line: 20 });
    insertFunction({ name: 'openDb', filePath: '/p/pairs/openDb.ts', line: 40 });
    insertFunction({ name: 'closeDb', filePath: '/p/pairs/closeDb.ts', line: 50 });
    insertCall(f1, 'openDb'); insertCall(f1, 'closeDb');
    insertCall(f2, 'openDb'); insertCall(f2, 'closeDb');

    await parity({
      expected: {
        'conventions/usage-pair': [],
        'conventions/error-handling': [],
        'conventions/naming': [],
        'conventions/export-shape': [],
      },
      exportsMap: new Map(),
      exportForms: [],
    });
  });
});

describe('conventions/error-handling — names the population (Directive K item 5)', () => {
  // The `confidence` figure the legacy message printed was the dominant shape's
  // mode share over exactly the filtered population the rule itself defines —
  // functions whose body `detectErrorHandlingShape` classifies. A bare "95%"
  // over that population is an opaque figure a reader can't size. The message
  // must name the population with the raw counts instead of a percentage.

  const ERROR_CONV: MinedConvention = {
    domain: 'error-handling',
    rule_id: 'conventions/error-handling',
    antecedent: null,
    consequent: null,
    pattern: 'try-catch',
    directory: '/p/errors',
    file_path: null,
    line: null,
    support: 2,
    total_cases: 3,
    confidence: 0.6667,
    exemplar_file: '/p/errors/e1.ts',
    exemplar_line: 10,
  };

  function errorFact(body: string): FunctionIndexFact {
    return {
      file: '/p/errors/e3.ts',
      name: 'e3',
      line: 30,
      endLine: 30,
      entityType: 'function',
      componentType: null,
      isExported: false,
      complexity: 0,
      body,
      errorHandlingShape: detectErrorHandlingShape(body, 'typescript'),
      functionCalls: [],
      usedImports: [],
      language: 'typescript',
    };
  }

  it('reports "2 of 3 error-handling functions", not a percentage', async () => {
    // e3 uses `promise-catch` while the directory convention is `try-catch`.
    const findings = await analyzeConventions(
      [errorFact("{ return fetch('/x').catch((e) => null); }")],
      [ERROR_CONV],
      [],
      [],
    );
    const eh = findings.filter((f) => f.ruleId === 'conventions/error-handling');
    expect(eh.length).toBe(1);
    expect(eh[0].message).toContain('2 of 3 error-handling functions');
    expect(eh[0].message).toContain('`try-catch`');
    expect(eh[0].message).not.toMatch(/\d+% of error-handling functions/);
  });
});
