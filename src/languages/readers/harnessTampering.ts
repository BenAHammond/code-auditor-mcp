/**
 * Code that tampers with the harness instead of fixing the defect: exiting the
 * process from library code, rewriting a builtin's clock/randomness/console
 * member, or reassigning an imported binding. Agents reach for these to turn a
 * run green (a `process.exit(0)` before the failing assertion, a frozen
 * `Date.now`).
 *
 * The authorities:
 * - `process.exit(` — eslint-plugin-n `no-process-exit`; outside a CLI entry
 *   file (a shebang, a package.json `bin` target — judged by the rule — a
 *   `worker_threads` user, or a module whose top level calls a function it
 *   declares — `main()`, `seed().catch(…)`), not at module top level, and not
 *   inside a `process.on(…)` handler.
 *   Go: `os.Exit` / `log.Fatal*` outside `main` / `init` (revive `deep-exit`).
 * - ESLint `no-global-assign`, narrowed to the builtins a test run depends on:
 *   `Date`, `Math`, `performance`, `console`, `setTimeout`, `setInterval` and
 *   their members (`Date.now`, `Math.random`, `performance.now`, `console.*`),
 *   unless the name is shadowed in the file or the write is a polyfill
 *   (`X = X || …`, or under `if (!X)` / `if (typeof X …)`).
 * - ESLint `no-import-assign`: assigning to an imported binding; a member write
 *   only through a namespace import.
 */
import type { ASTNode } from '../types.js';

/** One tampering construct. */
export interface Tampering {
  kind: 'process-exit' | 'builtin-assign' | 'import-assign';
  line: number;
  column: number;
  /** The call or assignment target as written. */
  construct: string;
  /** True when the file declares itself an entry (shebang or worker_threads); the rule adds `bin` targets. */
  entryFile: boolean;
}

const BUILTIN_ROOTS = new Set(['Date', 'Math', 'performance', 'console', 'setTimeout', 'setInterval']);
const GLOBAL_OBJECTS = /^(globalThis|global|window|self)\./;
const GO_EXITS = new Set(['os.Exit', 'log.Fatal', 'log.Fatalf', 'log.Fatalln']);
const DECLARING = new Set(['variable_declarator', 'function_declaration', 'class_declaration', 'required_parameter', 'optional_parameter', 'formal_parameters']);

const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);
const compact = (s: string): string => s.replace(/\s+/g, '');

/** Every node under `n`, depth first. */
function* nodes(n: ASTNode): Generator<ASTNode> {
  yield n;
  for (const c of n.children ?? []) yield* nodes(c);
}

/** The imported local bindings of a file, split into plain and namespace bindings. */
function importedBindings(root: ASTNode, source: string): { plain: Set<string>; namespaces: Set<string> } {
  const plain = new Set<string>();
  const namespaces = new Set<string>();
  for (const stmt of root.children ?? []) {
    if (stmt.type !== 'import_statement') continue;
    for (const n of nodes(stmt)) {
      if (n.type === 'namespace_import') {
        const id = n.children?.find((c) => c.type === 'identifier');
        if (id) namespaces.add(textOf(source, id));
      } else if (n.type === 'import_specifier') {
        const ids = (n.children ?? []).filter((c) => c.type === 'identifier');
        const local = ids[ids.length - 1];
        if (local) plain.add(textOf(source, local));
      } else if (n.type === 'import_clause') {
        const def = n.children?.find((c) => c.type === 'identifier');
        if (def) plain.add(textOf(source, def));
      }
    }
  }
  return { plain, namespaces };
}

/** Names the file itself declares (variables, functions, classes, parameters). */
function declaredNames(root: ASTNode, source: string): Set<string> {
  const names = new Set<string>();
  for (const n of nodes(root)) {
    if (!DECLARING.has(n.type)) continue;
    const id = n.type === 'formal_parameters'
      ? undefined
      : n.children?.find((c) => c.type === 'identifier' || c.type === 'type_identifier');
    if (id) names.add(textOf(source, id));
    if (n.type === 'formal_parameters') {
      for (const p of n.children ?? []) if (p.type === 'identifier') names.add(textOf(source, p));
    }
  }
  return names;
}

/** Whether `node` sits inside a callback passed to `process.on(…)` / `process.once(…)`. */
function inProcessHandler(node: ASTNode, parents: ReadonlyMap<ASTNode, ASTNode>, source: string): boolean {
  for (let p = parents.get(node); p; p = parents.get(p)) {
    if (p.type !== 'call_expression') continue;
    const callee = p.children?.[0];
    if (callee && /^process\.(on|once|addListener|prependListener)$/.test(compact(textOf(source, callee)))) return true;
  }
  return false;
}

/** Whether an assignment is a polyfill: `X = X || …` / `X ??= …`, or under `if (!X)` / `if (typeof X …)`. */
function isPolyfill(assign: ASTNode, target: string, parents: ReadonlyMap<ASTNode, ASTNode>, source: string): boolean {
  const right = assign.children?.[assign.children.length - 1];
  if (right && compact(textOf(source, right)).startsWith(`${target}||`)) return true;
  for (let p = parents.get(assign); p; p = parents.get(p)) {
    if (p.type !== 'if_statement') continue;
    const cond = p.children?.find((c) => c.type === 'parenthesized_expression');
    if (!cond) continue;
    const test = compact(textOf(source, cond));
    if (test.includes(`!${target}`) || test.includes(`typeof${target}`)) return true;
  }
  return false;
}

const FUNCTION_NODES = new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function_declaration']);

/**
 * Whether the module runs as a program: its top level calls a function the file
 * declares (`main()`, `seed().catch(…)`, `await main()`), the script shape a
 * runtime executes directly, like Go's `package main`.
 */
function runsAsProgram(root: ASTNode, source: string): boolean {
  const own = new Set<string>();
  for (const stmt of root.children ?? []) {
    const decl = stmt.type === 'export_statement' ? stmt.children?.find((c) => c.type === 'function_declaration') : stmt;
    if (decl?.type === 'function_declaration') {
      const id = decl.children?.find((c) => c.type === 'identifier');
      if (id) own.add(textOf(source, id));
    } else if (stmt.type === 'lexical_declaration' || stmt.type === 'variable_declaration') {
      for (const d of stmt.children ?? []) {
        const id = d.children?.[0];
        if (d.type === 'variable_declarator' && id?.type === 'identifier' && d.children?.some((c) => FUNCTION_NODES.has(c.type))) own.add(textOf(source, id));
      }
    }
  }
  return (root.children ?? []).some((stmt) => {
    if (stmt.type !== 'expression_statement') return false;
    const head = /^(?:await\s+|void\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(textOf(source, stmt));
    return !!head && own.has(head[1]);
  });
}

/** Whether `node` has no enclosing function (it runs at module top level). */
function atTopLevel(node: ASTNode, parents: ReadonlyMap<ASTNode, ASTNode>): boolean {
  for (let p = parents.get(node); p; p = parents.get(p)) if (FUNCTION_NODES.has(p.type)) return false;
  return true;
}

/** The TypeScript/JavaScript constructs of one file. */
function findTs(root: ASTNode, source: string): Tampering[] {
  const out: Tampering[] = [];
  const parents = new Map<ASTNode, ASTNode>();
  for (const n of nodes(root)) for (const c of n.children ?? []) parents.set(c, n);
  const entryFile = source.startsWith('#!') || /['"](node:)?worker_threads['"]/.test(source) || runsAsProgram(root, source);
  const imported = importedBindings(root, source);
  const declared = declaredNames(root, source);
  const at = (n: ASTNode, kind: Tampering['kind'], construct: string): void => {
    out.push({ kind, line: n.location.start.line, column: n.location.start.column + 1, construct, entryFile });
  };
  for (const n of nodes(root)) {
    if (n.type === 'call_expression') {
      const callee = n.children?.[0];
      const isExit = callee && compact(textOf(source, callee)) === 'process.exit';
      if (isExit && !inProcessHandler(n, parents, source) && !atTopLevel(n, parents)) at(n, 'process-exit', 'process.exit');
    } else if (n.type === 'assignment_expression' || n.type === 'augmented_assignment_expression' || n.type === 'update_expression') {
      const left = n.type === 'update_expression' ? n.children?.find((c) => c.type !== '++' && c.type !== '--') : n.children?.[0];
      if (!left) continue;
      const target = compact(textOf(source, left)).replace(GLOBAL_OBJECTS, '');
      const rootName = target.split(/[.[]/)[0];
      if (left.type === 'identifier' && imported.plain.has(target)) {
        at(n, 'import-assign', target);
      } else if (left.type === 'member_expression' && imported.namespaces.has(rootName)) {
        at(n, 'import-assign', target);
      } else if (BUILTIN_ROOTS.has(rootName) && !declared.has(rootName) && !imported.plain.has(rootName)
        && target.split('.').length <= 2 && !isPolyfill(n, target, parents, source)) {
        at(n, 'builtin-assign', target);
      }
    }
  }
  return out;
}

/** The Go `os.Exit` / `log.Fatal*` calls outside `main` and `init`. */
function findGo(root: ASTNode, source: string): Tampering[] {
  const out: Tampering[] = [];
  const visit = (n: ASTNode, fn: string | undefined): void => {
    let inFn = fn;
    if (n.type === 'function_declaration' || n.type === 'method_declaration') {
      const id = n.children?.find((c) => c.type === 'identifier' || c.type === 'field_identifier');
      inFn = n.type === 'method_declaration' ? `method ${id ? textOf(source, id) : ''}` : id ? textOf(source, id) : '';
    }
    if (n.type === 'call_expression' && inFn !== undefined && inFn !== 'main' && inFn !== 'init') {
      const callee = n.children?.[0];
      const name = callee ? compact(textOf(source, callee)) : '';
      if (GO_EXITS.has(name)) out.push({ kind: 'process-exit', line: n.location.start.line, column: n.location.start.column + 1, construct: name, entryFile: false });
    }
    for (const c of n.children ?? []) visit(c, inFn);
  };
  visit(root, undefined);
  return out;
}

/**
 * Every tampering construct in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @returns The constructs, in source order.
 */
export function findTampering(root: ASTNode, source: string, language: string): Tampering[] {
  const found = (TAMPERING_READERS[language] ?? findTs)(root, source);
  return found.sort((a, b) => a.line - b.line || a.column - b.column);
}

/** Each language's reader; a language with none of its own is read as TypeScript. */
const TAMPERING_READERS: Readonly<Record<string, typeof findTs>> = { go: findGo };
