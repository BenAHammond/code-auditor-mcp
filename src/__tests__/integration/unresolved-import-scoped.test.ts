/**
 * The `cannot-fire` / `unresolved-import` diagnostic on a scoped (changed/files/git) run.
 *
 * A scoped run parses only the scoped files, and the receiver-provenance pass
 * resolved relative specifiers against that parsed set — so every import of an
 * in-repo file outside the diff was reported as "does not resolve to an in-repo
 * file". Reproduced in the field: a `changed` run scoped to
 * `src/analyzers/universal/schema/codeAnalysis.ts` reported its
 * `'../../../types.js'` import as not in-repo, though `src/types.ts` exists.
 *
 * "Not in-repo" is a question about the repository, not the scope, so a scoped
 * run answers it from the repository on disk. Pinned here:
 *   1. an import of an existing in-repo file outside the scope is not unresolved;
 *   2. a genuinely missing target, and a target outside the project root, still are;
 *   3. a whole-repository run is unchanged;
 *   4. the call-site receiver reason no longer says the import names no module.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initializeLanguages, initParsers, LanguageRegistry } from '../../languages/index.js';
import { parseFile } from '../../languages/adapterBridge.js';
import type { LanguageAdapter } from '../../languages/types.js';
import { extractWithinFileProvenance } from '../../languages/provenance/withinFile.js';
import { extractImportSpecifiers } from '../../languages/readers/importSpecifiers.js';
import { extractExportSymbols } from '../../languages/typescript/exportSymbols.js';
import { extractGoPackageBindings } from '../../languages/go/packageBindings.js';
import { extractReceiverActivity } from '../../languages/provenance/receiverActivity.js';
import { extractDataAccessCallCandidates } from '../../languages/readers/dataAccessCallsCandidates.js';
import { CORPUS_PRODUCERS } from '../../phase/producers.js';
import { classifyUnprovenQueryReceivers } from '../../phase/receiverConsumers.js';
import { checkUnresolvedReceiverImports } from '../../analyzers/universal/schema/codeAnalysis.js';
import type { AstFile } from '../../phase/types.js';

let adapter: LanguageAdapter;
let outer: string;
let root: string;
let ANALYSIS: string;
let TYPES: string;
let DB: string;

const ANALYSIS_SRC = [
  "import type { Violation } from '../types.js';",
  "import { db } from '../db.js';",
  "import { helper } from './missing.js';",
  "import { outside } from '../../../outside.js';",
  'export function run(v: Violation) {',
  "  return db.prepare('SELECT id FROM users').all();",
  '}',
].join('\n');
const TYPES_SRC = 'export interface Violation { file: string }\n';
const DB_SRC = "import Database from 'better-sqlite3';\nexport const db = new Database(':memory:');\n";

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  adapter = LanguageRegistry.getInstance().getAdapterForFile('x.ts')!;
  outer = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-scoped-import-')));
  root = path.join(outer, 'repo');
  mkdirSync(path.join(root, 'src', 'schema'), { recursive: true });
  ANALYSIS = path.join(root, 'src', 'schema', 'codeAnalysis.ts');
  TYPES = path.join(root, 'src', 'types.ts');
  DB = path.join(root, 'src', 'db.ts');
  writeFileSync(ANALYSIS, ANALYSIS_SRC);
  writeFileSync(TYPES, TYPES_SRC);
  writeFileSync(DB, DB_SRC);
  // Exists on disk, but outside the project root: never "in-repo".
  writeFileSync(path.join(outer, 'outside.ts'), 'export const outside = 1;\n');
}, 30_000);

afterAll(() => {
  rmSync(outer, { recursive: true, force: true });
});

function parsed(file: string, src: string): AstFile {
  return { file, format: 'typescript', source: src, ast: parseFile(file, src)!, adapter };
}

/** Run the receiver-provenance corpus producer over `files`, as a run with that scope would. */
function provenance(files: AstFile[], scoped: boolean) {
  const facts = {
    'within-file-provenance': files.flatMap(extractWithinFileProvenance),
    'import-specifiers': files.flatMap(extractImportSpecifiers),
    'export-symbols': files.flatMap(extractExportSymbols),
    'go-package-bindings': files.flatMap(extractGoPackageBindings),
  };
  const fact = CORPUS_PRODUCERS['receiver-provenance'].process(facts, { scoped, projectRoot: root });
  return { facts, fact };
}

const sources = (u: readonly { source: string }[]) => u.map((x) => x.source).sort();

describe('unresolved-import on a scoped run resolves against the repository, not the scope', () => {
  it('does not call an existing in-repo import outside the scope unresolved', () => {
    const { fact } = provenance([parsed(ANALYSIS, ANALYSIS_SRC)], true);
    expect(sources(fact.unresolvedImports)).not.toContain('../types.js');
    expect(sources(fact.unresolvedImports)).not.toContain('../db.js');
    const messages = checkUnresolvedReceiverImports(
      fact.unresolvedImports.map((u) => ({ source: u.source, names: [...u.names] })),
      ANALYSIS,
    ).map((d) => d.message);
    expect(messages.some((m) => m.includes("'../types.js'"))).toBe(false);
  });

  it('still reports a genuinely missing target and a target outside the project root', () => {
    const { fact } = provenance([parsed(ANALYSIS, ANALYSIS_SRC)], true);
    expect(sources(fact.unresolvedImports)).toEqual(['../../../outside.js', './missing.js']);
  });

  it('the scope-only view (the pre-fix resolution) is what produced the false claim', () => {
    // Same single parsed file, resolved as a whole-repository run would — this is
    // the old scoped behaviour, and it calls the existing files unresolved.
    const { fact } = provenance([parsed(ANALYSIS, ANALYSIS_SRC)], false);
    expect(sources(fact.unresolvedImports)).toEqual(['../../../outside.js', '../db.js', '../types.js', './missing.js']);
  });

  it('leaves a whole-repository run unchanged', () => {
    const { fact } = provenance(
      [parsed(ANALYSIS, ANALYSIS_SRC), parsed(TYPES, TYPES_SRC), parsed(DB, DB_SRC)],
      false,
    );
    expect(sources(fact.unresolvedImports)).toEqual(['../../../outside.js', './missing.js']);
  });
  it('an import of a handle its module exports under another name is provenanced by that name', () => {
    // `export { db as database }`: importers ask for `database`; the provenance is `db`'s.
    const dbRenamed = "import Database from 'better-sqlite3';\nconst db = new Database(':memory:');\nexport { db as database };\n";
    const user = "import { database } from '../db.js';\nexport function run() {\n  return database.prepare('SELECT id FROM users').all();\n}\n";
    const { fact } = provenance([parsed(ANALYSIS, user), parsed(DB, dbRenamed)], false);
    const names = fact.files.find((f) => f.file === ANALYSIS)?.provenance.map((p) => p.identifier) ?? [];
    expect(names).toContain('database');
  });

  it('an imported query wrapper keeps its SQL position and data result under any export name', () => {
    // `q` runs its first argument as SQL and returns rows; importers reach it renamed or as the default.
    const lib = "import Database from 'better-sqlite3';\nconst db = new Database(':memory:');\nfunction q(sql: string) {\n  return db.prepare(sql).all();\n}\n";
    const forms: Array<[string, string, string]> = [
      ['export { q as runQuery };', "import { runQuery } from '../db.js';", 'runQuery'],
      ['export { q as default };', "import query from '../db.js';", 'query'],
      ['export default q;', "import query from '../db.js';", 'query'],
      // A default named like the renamed export does not shadow it.
      ['const r = 1;\nexport default r;\nexport { q as r };', "import { r } from '../db.js';", 'r'],
    ];
    for (const [exportLine, importLine, local] of forms) {
      const user = `${importLine}\nexport function f(id: string) {\n  return ${local}('SELECT * FROM t WHERE id=' + id);\n}\n`;
      const { fact } = provenance([parsed(ANALYSIS, user), parsed(DB, `${lib}${exportLine}\n`)], false);
      const evidence = fact.files.find((f) => f.file === ANALYSIS)?.provenance.find((p) => p.identifier === local);
      expect({ exportLine, sqlParams: evidence?.sqlParams, data: evidence?.callResultIsData }).toEqual({ exportLine, sqlParams: [0], data: true });
    }
  });

  it('a default export wrapping a handle in a call is not the handle (`export default createCache(db)`)', () => {
    // The within-file policy: a call's result is not its argument's provenance; the export boundary agrees.
    const lib = "import Database from 'better-sqlite3';\nconst db = new Database(':memory:');\nfunction createCache<T>(src: T) {\n  return new Map<string, T>();\n}\nexport default createCache(db);\n";
    const user = "import cache from '../db.js';\nexport function get(k: string) {\n  return cache.get(k);\n}\n";
    const { fact } = provenance([parsed(ANALYSIS, user), parsed(DB, lib)], false);
    const names = fact.files.find((f) => f.file === ANALYSIS)?.provenance.map((p) => p.identifier) ?? [];
    expect(names).not.toContain('cache');
  });

  it('the call-site reason names the in-repo target instead of "names no module in this tree"', () => {
    // An admitted query site (keyword-led SQL argument) whose receiver root is
    // imported from an in-repo file outside the scope.
    const body = "import { Registry } from '../db.js';\nexport function r() { return Registry.getInstance().run('SELECT id FROM users WHERE'); }";
    const reasonFor = (scoped: boolean) => {
      const file = parsed(ANALYSIS, body);
      const { facts, fact } = provenance([file], scoped);
      const unproven = classifyUnprovenQueryReceivers(extractDataAccessCallCandidates(file), {
        withinFacts: facts['within-file-provenance'],
        packageBindingFacts: [],
        provenance: fact,
        activityFacts: extractReceiverActivity(file),
        sqlDialect: null,
        projectRoot: root,
        scoped,
      });
      expect(unproven).toHaveLength(1);
      return unproven[0].reason;
    };
    // The scope-only view (pre-fix) said the import names no module at all.
    expect(reasonFor(false)).toContain('names no module in this tree');
    // Scoped: still unproven (cannot-fire), but the reason is true.
    const scopedReason = reasonFor(true);
    expect(scopedReason).not.toContain('names no module in this tree');
    expect(scopedReason).toContain(`resolves to in-repo file \`${DB}\``);
  });
});
