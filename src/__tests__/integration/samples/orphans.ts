/**
 * orphaned-nodes and circular-dependency over the dependency graph, end to end.
 * Only an inbound edge or a reference keeps a function alive: an unexported
 * function that calls others but is never called is orphaned; a function used
 * as a value (callback, export, JSX prop) is not. Nested closures belong to
 * their enclosing function. Lint suppressions for unused code are honored. Go
 * `main` is an entry point only in package main. A member call (`x.run()`) is
 * not a call to a free function of that name in another file. These cases
 * replace the orphaned-nodes and cross-file callee unit specs.
 */
import type { CaseSample, CaseSamples } from './types.js';

/** The shared leaf every fixture's functions call. */
const HELPER = 'function helper() { return 1; }';

/** A TypeScript fixture of these lines, in its own project. */
const ts = (name: string, path: string, lines: string[], extra: Partial<CaseSample> = {}): CaseSample =>
  ({ name, path, code: `${lines.join('\n')}\n`, ownProject: true, ...extra });

/** `Orphaned node "<name>"`, as the finding names it. */
const orphan = (name: string): string => `Orphaned node "${name}"`;

const GO_MOD = 'module example.com/p\n\ngo 1.22\n';
const GO_LIB = '// Package lib holds helpers.\npackage lib\n\n// Name returns the name.\nfunc Name() string { return "lib" }\n\nfunc main() { println("never run") }\n\nfunc init() { println("loaded") }\n';
/** A library with only its exported function and init: nothing in it is orphaned. */
const GO_LIB_CLEAN = '// Package lib holds helpers.\npackage lib\n\n// Name returns the name.\nfunc Name() string { return "lib" }\n\nfunc init() { println("loaded") }\n';
const GO_APP = '// Command app prints the name.\npackage main\n\nimport "example.com/p/lib"\n\nfunc main() { println(lib.Name()) }\n';

/** history() in a.ts, called by nothing in a.ts. */
const HISTORY = 'function history() {\n  return [];\n}\nexport const keep = 1;\n';

/** Orphan and cycle cases by rule ID. */
export const ORPHAN_CASES: CaseSamples = {
  'orphaned-nodes': {
    invalid: [
      ts('an unexported function with only outgoing calls is orphaned', 'src/a.ts',
        [HELPER, 'function deadCaller() { return helper(); }', 'export function main() { return helper(); }'],
        { count: 1, mentions: [orphan('deadCaller')] }),
      ts('a declaration name alone is not a reference to itself', 'src/decl.ts',
        [HELPER, 'const deadArrow = () => helper();', 'function deadFn() { return helper(); }', 'export function main() { return helper(); }'],
        { count: 2, mentions: [orphan('deadArrow'), orphan('deadFn')] }),
      ts('a dead top-level function with no calls at all is orphaned', 'src/dead.ts', ['function dead() { return 1; }'],
        { count: 1, mentions: [orphan('dead')] }),
      ts("another rule's suppression, or a plain comment, does not mark a declaration unused on purpose", 'src/other.ts',
        ['// eslint-disable-next-line no-console', 'function logs() { console.log(1); }', '// TODO: shared function', 'function stub() { return 0; }'],
        { count: 2, mentions: [orphan('logs'), orphan('stub')] }),
      { name: 'Go: //nolint:errcheck does not mark a function unused on purpose', path: 'lib/lib.go', ownProject: true,
        code: 'package lib\n\n//nolint:unused // kept for the migration\nfunc keep() int { return 1 }\n\nfunc bare() int { return 2 } //nolint\n\n//nolint:errcheck\nfunc other() int { return 3 }\n',
        files: { 'go.mod': GO_MOD }, count: 1, mentions: [orphan('other')] },
      { name: 'Go: an uncalled main in a library package is orphaned', path: 'lib/lib.go', ownProject: true,
        code: GO_LIB, files: { 'go.mod': GO_MOD, 'cmd/app/main.go': GO_APP }, count: 1, mentions: [orphan('main')] },
      ts('a member call in another file (client.conversations.history()) does not reach a free history()', 'src/lib/a.ts', [HISTORY], {
        files: { 'src/app/b.ts': "import { client } from './client';\nexport async function readChannel() {\n  return client.conversations.history({ channel: 'c' });\n}\n", 'src/app/client.ts': 'export const client: any = {};\n' },
        count: 1, mentions: [orphan('history')],
      }),
    ],
    valid: [
      ts('a called function with outgoing calls is not orphaned', 'src/a.ts',
        [HELPER, 'function mid() { return helper(); }', 'export function main() { return mid(); }'], { nearMiss: true }),
      ts('a recursive function referenced by name is not orphaned', 'src/rec.ts',
        ['function fact(n: number): number { return n <= 1 ? 1 : n * fact(n - 1); }', 'export function main() { return fact(3); }']),
      ts('a function used as a callback or an object-literal value is not orphaned', 'src/value.ts',
        [HELPER, 'function cb(x: number) { return helper() + x; }', 'function handler() { return helper(); }', 'export const handlers = { handler };', 'export function main(xs: number[]) { return xs.map(cb); }']),
      ts('exported functions, methods, closures and _-prefixed functions are not orphaned', 'src/guards.ts',
        [HELPER, 'export function entry() { return helper(); }', 'function _unused() { return helper(); }', 'export class K { run() { return helper(); } }', 'export function outer() { function inner() { return helper(); } return inner; }']),
      ts('a function referenced only via export default is not orphaned', 'src/page.ts', [HELPER, 'const LoginPage = () => helper();', 'export default LoginPage;']),
      ts('a function referenced only via an export clause is not orphaned', 'src/cmd.ts', [HELPER, 'const consoleREPL = async () => helper();', 'export { consoleREPL };']),
      ts('a function referenced only via module.exports is not orphaned', 'src/batch.js', [HELPER, 'function batchInsert() { return helper(); }', 'module.exports = batchInsert;']),
      ts('a function referenced only as a logical-or operand is not orphaned', 'src/wrap.ts', [HELPER, 'function wrapEscape() { return helper(); }', 'export function make(c: any) { return c.wrap || wrapEscape; }']),
      ts('a function referenced only as a JSX attribute value is not orphaned', 'src/app.tsx', [HELPER, 'function Fallback() { return helper(); }', 'export function App() { return <Boundary FallbackComponent={Fallback} />; }']),
      ts('a closure defined and called inside its enclosing function is not orphaned', 'src/called.ts', ['export function outer() {', '  function inner() { return 1; }', '  return inner.call(null);', '}']),
      ts('oxlint, eslint (with a description), a bare directive, biome and a same-line disable mark a declaration unused on purpose', 'src/examples.ts', [
        '// oxlint-disable-next-line eslint/no-unused-vars', 'async function seed() { return 1; }',
        '// eslint-disable-next-line @typescript-eslint/no-unused-vars -- kept for the docs example', 'const history = () => 2;',
        '// eslint-disable-next-line', 'function anyRule() { return 3; }',
        '// biome-ignore lint/correctness/noUnusedVariables: manual script', 'function viaBiome() { return 4; }',
        'function sameLine() { return 5; } // eslint-disable-line no-unused-vars',
      ]),
      { name: 'Go: main in package main is an entry point, and init in a library is too', path: 'cmd/app/main.go', ownProject: true, code: GO_APP, files: { 'go.mod': GO_MOD, 'lib/lib.go': GO_LIB_CLEAN } },
      ts('a bare call from another file reaches the function', 'src/a.ts', [HISTORY], { files: { 'src/b.ts': 'export function go() {\n  return history();\n}\n' } }),
      ts('a call through a namespace import reaches the function', 'src/a.ts', [HISTORY], { files: { 'src/b.ts': "import * as audit from './a';\nexport function go() { return audit.history(); }\n" } }),
      ts('a call through a require() binding reaches the function', 'src/a.js', [HISTORY], { files: { 'src/b.js': "const audit = require('./a');\nfunction go() { return audit.history(); }\nmodule.exports = { go };\n" } }),
    ],
  },
  'circular-dependency': {
    invalid: [
      ts('a real cross-file cycle around a file that holds a closure is still reported', 'src/a.ts',
        ["import { b } from './b';", 'export function outer(): number {', '  function inner(): number { return b(); }', '  return inner();', '}'],
        { files: { 'src/b.ts': "import { outer } from './a';\nexport function b(): number { return outer(); }\n" } }),
      ts('a call through a namespace import closes a cross-file cycle', 'src/a.ts',
        ["import { b } from './b';", 'export function run() { return b(); }'],
        { files: { 'src/b.ts': "import * as mod from './a';\nexport function b() { return mod.run(); }\n" } }),
    ],
    valid: [
      ts('a member call in another file does not close a cycle through a nested run()', 'src/runner.ts',
        ["import { write } from './ledger';", 'export function createRunner() {', '  async function run() { return write(); }', '  return { run };', '}'],
        { files: { 'src/ledger.ts': 'export function write(stmt: any) {\n  return stmt.run(1);\n}\n' }, nearMiss: true }),
    ],
  },
};
