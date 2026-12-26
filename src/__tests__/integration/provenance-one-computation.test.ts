/**
 * A file's DB-provenanced names (which receivers are database handles) have
 * one computation: buildProvenanceContext, which the legacy schema extraction
 * and the CLI read, and the phase receiver model, which data-access rules read,
 * both take them from classifyBuildProvenance over the file's within-file
 * extract. This checks the two consumers agree on the same file, the phase side
 * reached the way a run reaches it: through the within-file-provenance and
 * receiver-activity facts, serialized and rehydrated.
 *
 * Integration suite — real parsers (WASM), no disk.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initParsers, initializeLanguages, LanguageRegistry } from '../../languages/index.js';
import { parseFile } from '../../languages/adapterBridge.js';
import type { LanguageAdapter } from '../../languages/types.js';
import type { Dialect } from '../../facts/sql.js';
import { buildProvenanceContext, type ProvenanceEvidence } from '../../languages/provenance/provenance.js';
import { extractWithinFileProvenance } from '../../languages/provenance/withinFile.js';
import { extractReceiverActivity } from '../../languages/provenance/receiverActivity.js';
import { foldTsReceiverEnvironment } from '../../languages/typescript/receiverModel.js';
import { fileScopedExtract } from '../../phase/receiverProvenance.js';
import type { FileScopedProvenanceExtract } from '../../core/provenance/fileScopedProvenance.js';

const FILE = '/fixture/provenance.ts';
let ts: LanguageAdapter;

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const adapter = LanguageRegistry.getInstance().getAdapterForFile('x.ts');
  if (!adapter) throw new Error('TypeScript adapter not registered');
  ts = adapter;
});

/** A provenance map as sorted `name:reason` entries. */
function names(map: ReadonlyMap<string, ProvenanceEvidence>): string[] {
  return [...map.entries()].map(([name, e]) => `${name}:${e.reason}`).sort();
}

/** One seeded name, as the cross-file fixed point hands it to a file. */
function seed(name: string): Map<string, ProvenanceEvidence> {
  return new Map([[name, { identifier: name, reason: 'module', source: 'import from in-repo module', chain: [] }]]);
}

/** Both consumers' DB-provenanced names for one source. */
function bothSides(source: string, dialect: Dialect | null, seeds: Map<string, ProvenanceEvidence> = new Map()): { context: string[]; receiverModel: string[] } {
  const ast = parseFile(FILE, source);
  if (!ast) throw new Error('fixture did not parse');
  try {
    const context = buildProvenanceContext(ast, ts, source, { mode: 'hybrid', seedProvenance: seeds, sqlDialect: dialect }).dbProvenanced;
    const file = { file: FILE, format: 'typescript' as const, source, ast, adapter: ts };
    const extracts = new Map<string, FileScopedProvenanceExtract>();
    for (const fact of extractWithinFileProvenance(file)) {
      const extract = fileScopedExtract(fact);
      if (extract) extracts.set(FILE, extract);
    }
    const activity = extractReceiverActivity(file)[0];
    const folded = foldTsReceiverEnvironment({
      file: FILE,
      fileScopedExtracts: extracts,
      packageScopedExtracts: new Map(),
      packageBindingsByScope: new Map(),
      seeds: new Map([[FILE, seeds]]),
      activityByFile: activity ? new Map([[FILE, activity]]) : new Map(),
      sqlDialect: dialect,
      declaredTypePackages: undefined,
    });
    return { context: names(context), receiverModel: names(folded.dbProvenanced) };
  } finally {
    ast.dispose();
  }
}

const CASES: Array<{ name: string; source: string; dialect: Dialect | null; seeds?: Map<string, ProvenanceEvidence>; expected: string[] }> = [
  {
    name: 'a package import and a `new` declarator, propagated to an alias',
    source: "import Database from 'better-sqlite3';\nconst db = new Database('file.db');\nconst appDb = db;\n",
    dialect: null,
    expected: ['Database', 'appDb', 'db'],
  },
  {
    name: 'propagation from a driver factory through a member receiver',
    source: "import { drizzle } from 'drizzle-orm/libsql';\nconst db = drizzle({ url: ':memory:' });\nconst users = db.select().from('users');\n",
    dialect: null,
    expected: ['db', 'drizzle'],
  },
  {
    name: 'R3: a receiver proven by its SQL argument under a named dialect',
    source: "const dataSource = getConnection();\ndataSource.query(\"SELECT * FROM users WHERE org_id = ?\");\n",
    dialect: 'sqlite',
    expected: ['dataSource'],
  },
  {
    name: 'R3 under the default dialect when none is named',
    source: "const dataSource = getConnection();\ndataSource.query(\"SELECT * FROM users WHERE org_id = ?\");\n",
    dialect: null,
    expected: ['dataSource'],
  },
  {
    name: 'a wrapper function that forwards its SQL to a handle',
    source: "import Database from 'better-sqlite3';\nconst db = new Database(':memory:');\nfunction d1Query(sql) { return db.prepare(sql).all(); }\n",
    dialect: 'sqlite',
    expected: ['Database', 'd1Query', 'db'],
  },
  {
    name: 'a cross-file seed merged and propagated',
    source: "const appDb = sharedHandle();\nconst q = appDb.prepare('select 1').all();\n",
    dialect: 'sqlite',
    seeds: seed('sharedHandle'),
    expected: ['appDb', 'sharedHandle'],
  },
  {
    name: 'a file with no database signal',
    source: 'const x = 1;\nfunction f() { return x; }\n',
    dialect: 'sqlite',
    expected: [],
  },
];

describe('DB provenance has one computation', () => {
  for (const c of CASES) {
    it(`${c.name}: buildProvenanceContext and the phase receiver model agree`, () => {
      const { context, receiverModel } = bothSides(c.source, c.dialect, c.seeds);
      expect(context).toEqual(receiverModel);
      expect(context.map((entry) => entry.split(':')[0])).toEqual(c.expected);
    });
  }
});
