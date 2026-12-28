/**
 * Rule decisions from the rule-level unit specs, end to end: which
 * `@param` forms document a parameter, which `instanceof` types open-closed
 * counts, and what the error-handling and too-many-queries findings tell the
 * agent to do. They replace documentedParamNames, openClosedBoundTypes,
 * errorHandlingFix and tooManyQueriesFix.
 */
import { conventionCorpus } from '../../../analyzers/ruleRegistry.js';
import type { CaseSample, CaseSamples } from './types.js';

/** A function of `params` whose doc block is `doc`, with a body long enough to be judged. */
const documented = (doc: string, params: string): string =>
  `${doc}\nexport function run(${params}): void {\n  const line = [${params.split(',').map((p) => p.split(':')[0].replace(/[?\s]/g, '')).join(', ')}].join(' ');\n  const trimmed = line.trim();\n  console.info(trimmed);\n}\n`;

/** A Painter whose draw branches on `instanceof Circle`, with `binding` naming Circle. */
const painter = (binding: string): string =>
  `${binding}\n\nexport class Painter {\n  draw(shape: unknown) {\n    if (shape instanceof Circle) return 1;\n    return 0;\n  }\n}\n`;

/** One open-closed case per way a file binds the type it checks. */
const BINDINGS: ReadonlyArray<[string, string]> = [
  ["import { Circle } from './circle';", 'a named import'],
  ["import Circle from './circle';", 'a default import'],
  ['class Circle {}', 'a declaration in the file'],
  ["const { Circle } = require('./circle');", 'a destructured require'],
  ["const {\n  Square,\n  Circle,\n} = require('./shapes');", 'a destructured require over several lines'],
];

/** Every Go loader returns its error to the caller. */
const GO_PROPAGATE_CORPUS = {
  ...conventionCorpus((n, N) =>
    `package store\n\n// Load${N} reads one ${n}.\nfunc Load${N}(id string) (string, error) {\n\tv, err := fetch(id)\n\tif err != nil {\n\t\treturn "", err\n\t}\n\treturn v, nil\n}\n`, 'go'),
  'fetch.go': 'package store\n\nfunc fetch(id string) (string, error) { return id, nil }\n',
  'go.mod': 'module example.com/store\n\ngo 1.22\n',
};

/** Every TS fetch is awaited inside try/catch. */
const TS_TRY_CORPUS = conventionCorpus((n, N) =>
  `/** Fetches one ${n}. */\ndeclare function fetchJson(url: string): Promise<unknown>;\nexport async function fetch${N}(id: string): Promise<unknown> {\n  try {\n    return await fetchJson('/${n}s/' + id);\n  } catch (err) {\n    console.error(err);\n    return null;\n  }\n}\n`);

/** A better-sqlite3 module whose one function runs `n` prepared reads. */
const readsN = (n: number): string =>
  "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** Reads every table once. */\nexport function readAll(id: number) {\n" +
  Array.from({ length: n }, (_, i) => `  db.prepare('SELECT 1 FROM t${i} WHERE id = ?').get(id);\n`).join('') + '}\n';

/** A pages folder whose every page is its file's default export. */
const DEFAULT_PAGES = conventionCorpus((n, N) => `/** The ${n} page. */\nexport default function ${N}Page(): string {\n  return '${n}';\n}\n`);

/** A pages folder whose pages are consts exported as the default (`const XPage = …; export default XPage`). */
const DEFAULT_CONST_PAGES = conventionCorpus((n, N) => `/** The ${n} page. */\nconst ${N}Page = (): string => '${n}';\n\nexport default ${N}Page;\n`);

/** A folder whose every exported function is camelCase. */
const CAMEL_LOADERS = conventionCorpus((n, N) => `/** Loads one ${n}. */\nexport function load${N}(id: string): string {\n  return id;\n}\n`);

/** Rule cases by rule ID. */
export const RULE_CASES: CaseSamples = {
  'conventions/naming': {
    valid: [
      // Callers import `getUser`; the local name is the file's own business.
      { name: 'an aliased clause export is judged by the name it is exported as', path: 'profile.ts', files: CAMEL_LOADERS,
        code: "/** Loads the profile. */\nfunction get_profile(id: string): string {\n  return id;\n}\n\nexport { get_profile as getProfile };\n" },
    ],
  },
  'conventions/export-shape': {
    invalid: [
      { name: 'a named export alone in a folder of default-exported consts', path: 'about.ts', count: 1, mentions: ['use default export'], files: DEFAULT_CONST_PAGES,
        code: "/** The about page. */\nexport function AboutPage(): string {\n  return 'about';\n}\n" },
      { name: 'a named export alone in a default-export folder', path: 'about.ts', count: 1, mentions: ['use default export'], files: DEFAULT_PAGES,
        code: "/** The about page. */\nexport function AboutPage(): string {\n  return 'about';\n}\n" },
    ],
    valid: [
      // A file has one default slot, and the page holds it.
      // A named-export folder: the extra default does not unmake the named export.
      { name: 'a loader exported both by name and as the default keeps a named folder\'s form', path: 'quota.ts', files: CAMEL_LOADERS,
        code: "/** Loads one quota. */\nexport function loadQuota(id: string): string {\n  return id;\n}\n\nexport default loadQuota;\n" },
      { name: 'a page exported both by name and as the default keeps a default folder\'s form', path: 'settings.ts', files: DEFAULT_PAGES,
        code: "/** The settings page. */\nfunction SettingsPage(): string {\n  return 'settings';\n}\n\nexport { SettingsPage };\nexport default SettingsPage;\n" },
      { name: 'a named data loader beside the page that holds the default', path: 'home.ts', files: DEFAULT_PAGES,
        code: "/** Props for the home page. */\nexport function getServerSideProps(): { props: object } {\n  return { props: {} };\n}\n\n/** The home page. */\nexport default function HomePage(): string {\n  return 'home';\n}\n" },
    ],
  },
  'parameter-documentation': {
    valid: [
      { name: 'a @param tag with no type, a plain type, a dash description, nested-brace types and the optional forms', path: 'tags.ts',
        code: documented('/**\n * Runs the job.\n * @param a first\n * @param {string} b - second\n * @param {{ version: string } | { error: string }} registry The entry.\n * @param {number} [limit] cap\n * @param [mode=fast] how\n */',
          'a: string, b: string, registry: object, limit?: number, mode?: string') },
    ],
    invalid: [
      { name: 'a word inside a description is not a @param tag', path: 'prose.ts',
        code: documented('/** Sums values; @returns the total, not a @parameter list. */', 'values: number[]'), count: 1, mentions: ['values'] },
    ],
  },
  'solid/open-closed': {
    invalid: BINDINGS.map(([binding, form], i): CaseSample => ({
      name: `an instanceof against ${form} counts`, path: `painter${i}.ts`, code: painter(binding), count: 1, mentions: ['Painter'],
    })),
    valid: [
      { name: 'an instanceof against an ambient global is a platform check', path: 'tracker.ts',
        code: 'export class Tracker {\n  track(el: Element, e: unknown) {\n    if (el instanceof HTMLInputElement && el.type === "password") return;\n    if (e instanceof TypeError) return;\n  }\n}\n' },
    ],
  },
  'conventions/error-handling': {
    invalid: [
      { name: 'Go: a panic among propagators is told to return the error, and when a panic is right', path: 'widget.go',
        code: 'package store\n\n// LoadWidget reads one widget.\nfunc LoadWidget(id string) string {\n\tv, err := fetch(id)\n\tif err != nil {\n\t\tpanic(err)\n\t}\n\treturn v\n}\n',
        files: GO_PROPAGATE_CORPUS, ownProject: true, count: 1,
        mentions: ['return the error to the caller (`return …, err`', 'A panic is right only for a programming error that cannot happen at run time', 'code-audit dismiss <fingerprint>'] },
      { name: 'a promise chain among try/catch is told to await it, and when the chain is right', path: 'widget.ts',
        code: "/** Fetches one widget. */\ndeclare function fetchJson(url: string): Promise<unknown>;\nexport function fetchWidget(id: string): Promise<unknown> {\n  return fetchJson('/widgets/' + id).catch((err) => {\n    console.error(err);\n    return null;\n  });\n}\n",
        files: TS_TRY_CORPUS, ownProject: true, count: 1,
        mentions: ['await the call inside `try { … } catch (err) { … }`', 'If the promise cannot be awaited here (a callback that is not async)', '`code-audit dismiss <fingerprint> --reason "…"`'] },
    ],
  },
  'too-many-queries': {
    valid: [
      { name: 'with no config, five queries are at the one default ceiling', path: 'five.ts', code: readsN(5),
        ownProject: true, dependencies: { 'better-sqlite3': '^11.0.0' } },
      { name: 'a Map .get beside one prepared-statement read is no query', path: 'cached.ts',
        code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\nconst cache = new Map<number, string>();\n\n/** One name, from the cache when it holds one. */\nexport function nameOf(id: number) {\n  if (cache.get(id)) return cache.get(id);\n  const row = db.prepare('SELECT name FROM users WHERE id = ?').get(id);\n  cache.set(id, String(row));\n  return cache.get(id);\n}\n",
        ownProject: true, dependencies: { 'better-sqlite3': '^11.0.0' }, config: { schema: { maxQueriesPerFunction: 1 } } },
    ],
    invalid: [
      { name: 'with no config, six queries exceed the one default ceiling of 5', path: 'six.ts', code: readsN(6),
        ownProject: true, dependencies: { 'better-sqlite3': '^11.0.0' }, count: 1, mentions: ['exceeding the maximum of 5'] },
      { name: 'a prepared statement run by .get() is a query', path: 'intake.ts',
        code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** Takes in one record. */\nexport function intake(id: number) {\n  db.prepare('SELECT 1 FROM a WHERE id = ?').get(id);\n  db.prepare('SELECT 1 FROM b WHERE id = ?').get(id);\n  db.prepare('INSERT INTO c (id) VALUES (?)').run(id);\n}\n",
        ownProject: true, dependencies: { 'better-sqlite3': '^11.0.0' }, config: { schema: { maxQueriesPerFunction: 2 } }, count: 1,
        mentions: ["Function 'intake' has 3 queries, exceeding the maximum of 2 (lines 7, 8 and 9)."] },
      { name: 'names each query line, and the split / join / dismiss advice', path: 'intake.ts',
        code: 'declare function getDb(): D1Database;\nconst db: D1Database = getDb();\n\n/** Takes in one record. */\nexport function intake(id: number) {\n  db.query("SELECT 1 FROM a WHERE id = ?", [id]);\n  db.query("SELECT 1 FROM b WHERE id = ?", [id]);\n  db.query("INSERT INTO c (id) VALUES (?)", [id]);\n}\n',
        ownProject: true, dependencies: { '@cloudflare/workers-types': '^4.0.0' }, config: { schema: { maxQueriesPerFunction: 2 } }, count: 1,
        mentions: ["Function 'intake' has 3 queries, exceeding the maximum of 2 (lines 6, 7 and 8).", "Split 'intake' by step", 'pass the transaction to them', 'dismiss this finding with that reason'] },
    ],
  },
};
