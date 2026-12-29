/**
 * Reader decisions proven through the rules that read them: how a call's
 * result is discharged, how a type-only import is classified, and which
 * template literals are duplicate text. They replace the reader unit specs
 * (callDischarges, importTypeForm, templateLiteralDuplicates).
 */
import { conventionCorpus } from '../../../analyzers/ruleRegistry.js';
import type { CaseSample, CaseSamples } from './types.js';

/** A module whose four functions each return `literal`. */
const fourReturns = (literal: string): string =>
  [1, 2, 3, 4].map((i) => `export function f${i}(token: string) {\n  return ${literal};\n}\n`).join('');

/** Every save begins a transaction, destructures it from the awaited result, and commits it. */
const TS_TX_CORPUS = {
  ...conventionCorpus((n, N) =>
    `/** Saves ${n}s. */\nimport { begin } from './db';\n\nexport async function save${N}s(): Promise<void> {\n  const { tx } = await begin();\n  tx.write('${n}s');\n  await tx.commit();\n}\n`),
  'db.ts': '/** A transaction. */\nexport class Tx {\n  /** Writes a table. */\n  write(table: string): void { void table; }\n\n  /** Commits the transaction. */\n  async commit(): Promise<void> {}\n}\n\n/** Begins a transaction. */\nexport async function begin(): Promise<{ tx: Tx }> { return { tx: new Tx() }; }\n',
};

/** The Go corpora's module file. */
const GO_MOD = 'module example.com/store\n\ngo 1.22\n';

/** Every Go save begins a transaction and returns its Commit. */
const GO_TX_CORPUS = {
  ...conventionCorpus((n, N) => `package store\n\n// Save${N}s saves ${n}s.\nfunc Save${N}s() error {\n\ttx, _ := Begin()\n\ttx.Write("${n}s")\n\treturn tx.Commit()\n}\n`, 'go'),
  'tx.go': 'package store\n\n// Tx is a transaction.\ntype Tx struct{}\n\n// Write writes a table.\nfunc (t *Tx) Write(table string) {}\n\n// Commit commits it.\nfunc (t *Tx) Commit() error { return nil }\n\n// Begin begins one.\nfunc Begin() (*Tx, error) { return &Tx{}, nil }\n',
  'go.mod': GO_MOD,
};

/** Every Go decode checks its error with errors.Is: a reading of the result, not a release of it. */
const GO_ERRORS_IS_CORPUS = {
  ...conventionCorpus((n, N) =>
    `package store\n\nimport "errors"\n\n// Load${N} decodes one ${n}.\nfunc Load${N}(b []byte) error {\n\t_, err := Decode(b)\n\tif errors.Is(err, ErrBad) {\n\t\treturn nil\n\t}\n\treturn err\n}\n`, 'go'),
  'decode.go': 'package store\n\nimport "errors"\n\n// ErrBad is a bad input.\nvar ErrBad = errors.New("bad")\n\n// Decode decodes b.\nfunc Decode(b []byte) (int, error) { return len(b), nil }\n',
  'go.mod': GO_MOD,
};

/** Every Go getter locks, defers the unlock, and looks up through a pure key helper. */
const GO_LOCK_CORPUS = {
  ...conventionCorpus((n, N) =>
    `package store\n\n// Get${N} reads one ${n}.\nfunc (s *S) Get${N}(a, b string) int {\n\ts.mu.Lock()\n\tdefer s.mu.Unlock()\n\treturn s.m[key(a, b)]\n}\n`, 'go'),
  's.go': 'package store\n\nimport "sync"\n\n// S is a guarded map.\ntype S struct {\n\tmu sync.Mutex\n\tm  map[string]int\n}\n\nfunc key(a, b string) string { return a + b }\n',
  'go.mod': GO_MOD,
};

/** A file beside `corpus` that `conventions/usage-pair` judges against it. */
const paired = (name: string, path: string, code: string, files: Record<string, string>, invalid?: { mentions: readonly string[] }): CaseSample => ({
  name, path, code, files, ownProject: true, ...(invalid ? { count: 1, mentions: invalid.mentions } : {}),
});

/** Every import of the import-form corpus is named; a type-only named import is named too. */
const IMPORT_FORM_CORPUS = conventionCorpus((n) =>
  `/** The ${n} file path. */\nimport { join } from 'node:path';\n\nexport function ${n}Path(dir: string): string { return join(dir, '${n}'); }\n`);

/** One migration declaring the tables the collection-facade cases read. */
const TABLE_FILES = { 'migrations/001_init.sql': 'CREATE TABLE users (id integer PRIMARY KEY, name text);\nCREATE TABLE project_tasks (id integer PRIMARY KEY, title text);\n' };

/** A case over TABLE_FILES naming its tables through a collection facade. */
const tables = (name: string, path: string, code: string, invalid?: { mentions: readonly string[] }): CaseSample => ({
  name, path, code, files: TABLE_FILES, ownProject: true, dependencies: { 'better-sqlite3': '^11.0.0' }, ...(invalid ? { count: 1, mentions: invalid.mentions } : {}),
});

/** Two near-identical call chains on `root`, assigned to the same target. */
const twoChains = (imports: string, root: string): string =>
  `${imports}\n\nlet saved: unknown;\nsaved = ${root}.open().write().flush().close();\nsaved = ${root}.open().write().flush().close().done();\nexport { saved };\n`;

/** A Go package whose declared `cancel` queries, and a loop that calls `body`. */
const goCancel = (body: string): string => `package p

import (
\t"context"
\t"database/sql"
)

func cancel(db *sql.DB, id int) { db.QueryRow("SELECT name FROM users WHERE id = $1", id) }

func Serve(db *sql.DB, ids []int, stop context.CancelFunc) {
\tfor _, id := range ids {
${body}
\t}
}
`;

/** What an import-form finding tells a default import of a named-import module to do. */
const USE_NAMED = 'use named import';

/** Reader cases by rule ID. */
export const READER_CASES: CaseSamples = {
  'duplicate-string-literal': {
    invalid: [{ name: 'a plain template literal is text: four copies are reported', path: 'messages.ts', code: fourReturns('`Request failed, try again`'), count: 1, mentions: ['appears 4 times'] }],
    valid: [{ name: 'a template with a substitution is not a duplicate string', path: 'auth.ts', code: fourReturns('`Bearer ${token}`') }],
  },
  'conventions/usage-pair': {
    invalid: [
      paired('an awaited, destructured result is discharged by its bound name: a save that never commits', 'widget.ts',
        "/** Saves widgets. */\nimport { begin } from './db';\n\nexport async function saveWidgets(): Promise<void> {\n  const { tx } = await begin();\n  tx.write('widgets');\n}\n",
        TS_TX_CORPUS, { mentions: ['commit'] }),
      paired('Go: a method called on the bound result discharges it: a save that never commits', 'widget.go',
        'package store\n\n// SaveWidgets saves widgets.\nfunc SaveWidgets() error {\n\ttx, _ := Begin()\n\ttx.Write("widgets")\n\treturn nil\n}\n',
        GO_TX_CORPUS, { mentions: ['Commit'] }),
    ],
    valid: [
      paired('an awaited, destructured result committed by its bound name', 'widget.ts',
        "/** Saves widgets. */\nimport { begin } from './db';\n\nexport async function saveWidgets(): Promise<void> {\n  const { tx } = await begin();\n  tx.write('widgets');\n  await tx.commit();\n}\n",
        TS_TX_CORPUS),
      paired('Go: errors.Is reads a result and discharges nothing, so no pair is learned', 'widget.go',
        'package store\n\n// LoadWidget decodes one widget.\nfunc LoadWidget(b []byte) error {\n\t_, err := Decode(b)\n\treturn err\n}\n',
        GO_ERRORS_IS_CORPUS),
      paired('Go: a pure helper beside a lock discharges nothing, so no pair is learned', 'widget.go',
        'package store\n\n// GetWidget reads one widget.\nfunc (s *S) GetWidget(a string) int {\n\ts.mu.Lock()\n\tdefer s.mu.Unlock()\n\treturn s.m[a]\n}\n',
        GO_LOCK_CORPUS),
    ],
  },
  'unknown-table': {
    invalid: [
      tables('a collection facade is built over the literal table it is given', 'tasks.ts',
        "import Database from 'better-sqlite3';\n\ndeclare class SqliteCollectionAdapter { constructor(db: unknown, table: string); }\nconst db = new Database('app.db');\n\n/** The task collection. */\nexport const tasks = new SqliteCollectionAdapter(db, 'project_taskz');\n",
        { mentions: ['project_taskz'] }),
    ],
    valid: [
      tables('a facade over a declared table; another constructor and a computed name are no table', 'tasks.ts',
        "import Database from 'better-sqlite3';\n\ndeclare class SqliteCollectionAdapter { constructor(db: unknown, table: string); }\nconst db = new Database('app.db');\ndeclare const name: string;\n\n/** The task collection. */\nexport const tasks = new SqliteCollectionAdapter(db, 'project_tasks');\nexport const other = new Map([[db, 'not_a_table']]);\nexport const dynamic = new SqliteCollectionAdapter(db, name);\n"),
    ],
  },
  'dry/similar-expression': {
    invalid: [
      { name: 'a chain rooted at a project alias import is project code', path: 'report.ts', code: twoChains("import { store } from '@/lib/store';", 'store'), count: 1 },
      { name: 'Lua: the same keyed table assigned twice, a bracketed string key read as its name', path: 'report.lua',
        code: 'local M = {}\nM.summary = { completedAt = now, tables = t, tableCounts = tc, stagingCounts = sc, steps = st }\nM.summary = { completedAt = now, ["tables"] = t, tableCounts = tc, stagingCounts = sc, steps = st, durationMs = d }\nreturn M\n',
        count: 1, mentions: ['completedAt'] },
      {
        name: 'a chain rooted at a tsconfig paths alias is project code, though the alias is a valid package name',
        path: 'src/report.ts',
        code: twoChains("import { store } from 'components/store';", 'store'),
        files: { 'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { 'components/*': ['src/components/*'] } } }) },
        ownProject: true,
        count: 1,
      },
    ],
    valid: [
      { name: 'a chain rooted at a package import is the package\'s API, not duplicated logic', path: 'schema.ts', code: twoChains("import { store } from 'zod';", 'store') },
      { name: 'Lua: positional fields carry no names, and a multi-target assignment is no single target', path: 'list.lua',
        code: 'local M = {}\nM.order = { 1, 2, 3, 4, 5 }\nM.order = { 1, 2, 3, 4, 5, 6 }\nM.a, M.b = { w = 1, x = 2, y = 3, z = 4 }, { w = 1, x = 2, y = 3, z = 4 }\nreturn M\n' },
    ],
  },
  'loop-query': {
    invalid: [
      { name: 'Go: a loop calling the declared function that queries', path: 'serve.go', code: goCancel('\t\tcancel(db, id)'), count: 1, mentions: ['cancel'] },
    ],
    valid: [
      { name: 'Go: a call through a local of the same name, or a parameter, is not the declared function', path: 'serve.go',
        code: goCancel('\t\t_, cancel := context.WithCancel(context.Background())\n\t\tcancel()\n\t\tstop()\n\t\t_ = id') },
      { name: 'a call through a local function value is not the declared function of that name', path: 'retry.ts',
        code: "import { Pool } from 'pg';\nconst pool = new Pool();\n/** Loads one user. */\nexport async function load(id: number) {\n  return pool.query('SELECT name FROM users WHERE id = $1', [id]);\n}\n/** Reads every cached name. */\nexport function all(ids: number[], cache: Map<number, string>) {\n  const load = (id: number) => cache.get(id);\n  for (const id of ids) load(id);\n}\n",
        ownProject: true, dependencies: { pg: '^8.11.0' } },
    ],
  },
  'conventions/import-form': {
    valid: [{
      name: 'a type-only named import, one-line or multi-line, is a named import',
      path: 'widget.ts',
      code: "/** The widget file path. */\nimport type { PathLike } from 'node:fs';\nimport type {\n  Stats,\n  Dirent as Entry,\n} from 'node:fs';\nimport { join } from 'node:path';\n\nexport function widgetPath(dir: string, _p?: PathLike, _s?: Stats, _e?: Entry): string { return join(dir, 'widget'); }\n",
      files: IMPORT_FORM_CORPUS,
      ownProject: true,
    }, {
      name: 'an import line inside a template literal is generated text, not an import',
      path: 'codegen.ts',
      code: "/** The codegen file path. */\nimport { join } from 'node:path';\n\n/** Source for a generated module. */\nexport function codegenSource(): string {\n  return `\nimport path from 'node:path';\nexport const where = path.join('a', 'b');\n`;\n}\n\nexport function codegenPath(dir: string): string { return join(dir, 'codegen'); }\n",
      files: IMPORT_FORM_CORPUS,
      ownProject: true,
    }, {
      name: 'an import line inside a block comment is commented out, not an import',
      path: 'retired.ts',
      code: "/** The retired file path. */\nimport { join } from 'node:path';\n/*\nimport path from 'node:path';\n*/\n\nexport function retiredPath(dir: string): string { return join(dir, 'retired'); }\n",
      files: IMPORT_FORM_CORPUS,
      ownProject: true,
    }],
    invalid: [{
      name: 'a real default import after a multi-line template literal is flagged on its own line',
      path: 'banner.ts',
      code: "/** The banner text. */\nexport const banner = `\nline one\nline two\n`;\nimport path from 'node:path';\n\nexport function bannerPath(dir: string): string { return path.join(dir, 'banner'); }\n",
      files: IMPORT_FORM_CORPUS,
      ownProject: true,
      count: 1,
      mentions: [USE_NAMED],
      at: { line: 6 },
    }, {
      name: 'a regex literal holding a comment opener or a backtick hides no import after it',
      path: 'slashes.ts',
      code: "/** Leading slashes. */\nexport const LEADING = /^\\/*/;\n/** A backtick. */\nexport const TICK = /[`]/;\nimport path from 'node:path';\n\nexport function slashesPath(dir: string): string { return path.join(dir.replace(LEADING, ''), 'x'); }\n",
      files: IMPORT_FORM_CORPUS,
      ownProject: true,
      count: 1,
      mentions: [USE_NAMED],
      at: { line: 5 },
    }, {
      name: 'a backtick in JSX text hides no require after it',
      path: 'keys.tsx',
      code: "/** The key hint. */\nexport const Hint = () => <p>Press <kbd>`</kbd> to open</p>;\nconst path = require('node:path');\n\nexport function keysPath(dir: string): string { return path.join(dir, 'keys'); }\n",
      files: IMPORT_FORM_CORPUS,
      ownProject: true,
      count: 1,
      mentions: [USE_NAMED],
      at: { line: 3 },
    }, {
      name: 'a backtick in a regex after a closing paren hides no require after it',
      path: 'ticks.ts',
      code: "/** Whether a line holds a backtick. */\nexport function ticked(ok: boolean, s: string): void { if (ok) /`/.test(s); }\nconst path = require('node:path');\n\nexport function ticksPath(dir: string): string { return path.join(dir, 'ticks'); }\n",
      files: IMPORT_FORM_CORPUS,
      ownProject: true,
      count: 1,
      mentions: [USE_NAMED],
      at: { line: 3 },
    }],
  },
};
