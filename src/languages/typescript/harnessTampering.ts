/**
 * TypeScript / JavaScript harness tampering: `process.exit(` outside an entry
 * file, a write to a builtin the test run depends on, or an assignment to an
 * imported binding. The authorities are listed in readers/harnessTampering.ts.
 */
import type { ASTNode } from '../types.js';
import type { Tampering } from '../../facts/tampering.js';
import { TS_FUNCTION_SCOPES } from './functionNodes.js';
import { nodeText } from '../astText.js';

const BUILTIN_ROOTS = new Set(['Date', 'Math', 'performance', 'console', 'setTimeout', 'setInterval']);
const GLOBAL_OBJECTS = /^(globalThis|global|window|self)\./;
const DECLARING = new Set(['variable_declarator', 'function_declaration', 'class_declaration', 'required_parameter', 'optional_parameter', 'formal_parameters']);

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
        if (id) namespaces.add(nodeText(source, id));
      } else if (n.type === 'import_specifier') {
        const ids = (n.children ?? []).filter((c) => c.type === 'identifier');
        const local = ids[ids.length - 1];
        if (local) plain.add(nodeText(source, local));
      } else if (n.type === 'import_clause') {
        const def = n.children?.find((c) => c.type === 'identifier');
        if (def) plain.add(nodeText(source, def));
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
    if (id) names.add(nodeText(source, id));
    if (n.type === 'formal_parameters') {
      for (const p of n.children ?? []) if (p.type === 'identifier') names.add(nodeText(source, p));
    }
  }
  return names;
}

/** Whether `node` sits inside a callback passed to `process.on(…)` / `process.once(…)`. */
function inProcessHandler(node: ASTNode, parents: ReadonlyMap<ASTNode, ASTNode>, source: string): boolean {
  for (let p = parents.get(node); p; p = parents.get(p)) {
    if (p.type !== 'call_expression') continue;
    const callee = p.children?.[0];
    if (callee && /^process\.(on|once|addListener|prependListener)$/.test(compact(nodeText(source, callee)))) return true;
  }
  return false;
}

/** Whether an assignment is a polyfill: `X = X || …` / `X ??= …`, or under `if (!X)` / `if (typeof X …)`. */
function isPolyfill(assign: ASTNode, target: string, parents: ReadonlyMap<ASTNode, ASTNode>, source: string): boolean {
  const right = assign.children?.[assign.children.length - 1];
  if (right && compact(nodeText(source, right)).startsWith(`${target}||`)) return true;
  for (let p = parents.get(assign); p; p = parents.get(p)) {
    if (p.type !== 'if_statement') continue;
    const cond = p.children?.find((c) => c.type === 'parenthesized_expression');
    if (!cond) continue;
    const test = compact(nodeText(source, cond));
    if (test.includes(`!${target}`) || test.includes(`typeof${target}`)) return true;
  }
  return false;
}


/**
 * What a module reads to learn whether it was launched as the program: the
 * launched script's path (`process.argv[1]`, which an `import.meta.url`
 * comparison is made against), `require.main`, `import.meta.main` or Bun's
 * `Bun.main` (`import.meta.path === Bun.main`). A flag
 * read (`process.argv.includes('--debug')`) says how it was run, not whether
 * it is the program.
 */
const LAUNCH_CHECK = /process\.argv(?:\[1\]|\.at\(1\))|import\.meta\.main\b|require\.main\b|\bBun\.main\b/;
/** A read of the program's own command-line arguments: `process.argv.slice(2)`, `process.argv[2]`. */
const ARGUMENTS_READ = /^process\.argv\s*(?:\.slice\(\s*2\s*\)|\[\s*[2-9]\s*\])$/;
/** node:util as a module specifier, closing a `from` or a `require(`. */
const UTIL = String.raw`['"](?:node:)?util['"]`;
/** `{ parseArgs }` / `{ parseArgs as x }` / `{ parseArgs: x }` destructured from node:util. */
const UTIL_NAMED = new RegExp(String.raw`\{([^}]*)\}\s*(?:from\s*${UTIL}|=\s*require\s*\(\s*${UTIL}\s*\))`, 'g');
/** node:util bound whole: `import util from`, `import * as util from`, `const util = require(`. */
const UTIL_WHOLE = new RegExp(String.raw`(?:import\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s*${UTIL}|(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\s*\(\s*${UTIL}\s*\))`, 'g');

/** The callees that are node:util's `parseArgs` in this file: its bound name (`parseArgs`, an alias), or `<util>.parseArgs` through a whole-module binding. */
function parseArgsCallees(source: string): Set<string> {
  const out = new Set<string>();
  for (const m of source.matchAll(UTIL_NAMED)) {
    for (const part of m[1].split(',')) {
      const [name, alias] = part.trim().split(/\s*(?:\bas\b|:)\s*/);
      if (name === 'parseArgs') out.add(alias || name);
    }
  }
  for (const m of source.matchAll(UTIL_WHOLE)) out.add(`${m[1] ?? m[2]}.parseArgs`);
  return out;
}

/** Every node of a top-level statement that runs when the module loads: not a function, method or class body, nor inside one. */
function* loadTime(n: ASTNode): Generator<ASTNode> {
  if (TS_FUNCTION_SCOPES.has(n.type) || n.type === 'class_body') return;
  yield n;
  for (const c of n.children ?? []) yield* loadTime(c);
}

/**
 * Whether the module reads its command-line arguments when it loads: `const [dir, port] =
 * process.argv.slice(2)`, `parseArgs(…)` from node:util. An argument compared with a string
 * (`process.argv[2] === '--verbose'`) is a flag read, which says how the module was run, not
 * that it is the program.
 */
function readsArgumentsAtLoad(root: ASTNode, source: string): boolean {
  const parseArgs = parseArgsCallees(source);
  const atLoad = (root.children ?? []).flatMap((stmt) => [...loadTime(stmt)]);
  const flagReads = new Set(atLoad.filter((n) => n.type === 'binary_expression' && (n.children ?? []).some((c) => c.type === 'string'))
    .flatMap((n) => n.children ?? []));
  return atLoad.some((n) => {
    if (n.type !== 'call_expression' && n.type !== 'subscript_expression') return false;
    if (ARGUMENTS_READ.test(compact(nodeText(source, n)))) return !flagReads.has(n);
    if (n.type !== 'call_expression' || parseArgs.size === 0) return false;
    return parseArgs.has(compact(nodeText(source, n.children?.[0] as ASTNode)));
  });
}

/**
 * Whether the module runs as a program: its top level calls a function the file
 * declares (`main()`, `seed().catch(…)`, `await main()`), the script shape a
 * runtime executes directly, like Go's `package main`; or it has a main guard,
 * a top-level `if` that tests how it was launched (`if (require.main === module)`,
 * or `const isMain = process.argv[1]?.includes("x"); if (isMain) …`); or its
 * top level reads its command-line arguments when it loads (`const [dir,
 * port] = process.argv.slice(2)`), which only a program run with them does; a
 * read inside a function (a default parameter, an exported `cli()`) runs only
 * when something calls it.
 */
function runsAsProgram(root: ASTNode, source: string): boolean {
  const topLevelValues = new Map<string, string>();
  for (const stmt of root.children ?? []) {
    if (stmt.type !== 'lexical_declaration' && stmt.type !== 'variable_declaration') continue;
    for (const d of stmt.children ?? []) {
      const id = d.children?.[0];
      if (d.type === 'variable_declarator' && id?.type === 'identifier') topLevelValues.set(nodeText(source, id), nodeText(source, d));
    }
  }
  const mainGuard = (root.children ?? []).some((stmt) => {
    const cond = stmt.type === 'if_statement' ? stmt.children?.find((c) => c.type === 'parenthesized_expression') : undefined;
    if (!cond) return false;
    const text = nodeText(source, cond);
    if (LAUNCH_CHECK.test(text)) return true;
    return [...nodes(cond)].some((n) => n.type === 'identifier' && LAUNCH_CHECK.test(topLevelValues.get(nodeText(source, n)) ?? ''));
  });
  if (mainGuard) return true;
  if (readsArgumentsAtLoad(root, source)) return true;
  const own = new Set<string>();
  for (const stmt of root.children ?? []) {
    const decl = stmt.type === 'export_statement' ? stmt.children?.find((c) => c.type === 'function_declaration') : stmt;
    if (decl?.type === 'function_declaration') {
      const id = decl.children?.find((c) => c.type === 'identifier');
      if (id) own.add(nodeText(source, id));
    } else if (stmt.type === 'lexical_declaration' || stmt.type === 'variable_declaration') {
      for (const d of stmt.children ?? []) {
        const id = d.children?.[0];
        if (d.type === 'variable_declarator' && id?.type === 'identifier' && d.children?.some((c) => TS_FUNCTION_SCOPES.has(c.type))) own.add(nodeText(source, id));
      }
    }
  }
  return (root.children ?? []).some((stmt) => {
    if (stmt.type !== 'expression_statement') return false;
    const head = /^(?:await\s+|void\s+)?([A-Za-z_$][\w$]*)\s*\(/.exec(nodeText(source, stmt));
    return !!head && own.has(head[1]);
  });
}

/**
 * Whether an assignment wraps the builtin it replaces: the new value is a
 * function that calls the original, saved beforehand, unconditionally (a
 * statement of its own body, or its whole expression body) with every argument
 * it was given (`const orig = console.error.bind(console); console.error =
 * (...a) => { orig(...a); post(a); }`). Every caller still gets the real
 * behaviour, with something added (a log tap, error reporting), so nothing the
 * test run depends on is substituted. A block body must return the original's
 * result, unless the builtin returns nothing (`console.*`): `Date.now = () => {
 * origNow(); }` makes every clock read `undefined`. A wrapper that changes an argument
 * (`orig(fn, 0)`), the result (`now() + 86_400_000`) or whether the original
 * runs (`if (…) orig(...a)`) substitutes behaviour.
 */
function wrapsOriginal(assign: ASTNode, target: string, root: ASTNode, source: string): boolean {
  const value = assign.children?.[assign.children.length - 1];
  if (!value || !TS_FUNCTION_SCOPES.has(value.type)) return false;
  const saved = new Set<string>();
  for (const n of nodes(root)) {
    if (n.type !== 'variable_declarator') continue;
    const id = n.children?.[0];
    const init = compact(nodeText(source, n.children?.[n.children.length - 1] ?? n)).replace(GLOBAL_OBJECTS, '');
    if (id?.type === 'identifier' && id !== n.children?.[n.children.length - 1] && (init === target || init.startsWith(`${target}.bind(`))) {
      saved.add(nodeText(source, id));
    }
  }
  if (saved.size === 0) return false;
  // A named function expression's own name is an identifier too: only an arrow takes a bare one as its parameter.
  const params = value.children?.find((c) => c.type === 'formal_parameters')
    ?? (value.type === 'arrow_function' ? value.children?.find((c) => c.type === 'identifier') : undefined);
  const names = params ? parameterNames(nodeText(source, params)) : [];
  const body = value.children?.[value.children.length - 1];
  if (!body) return false;
  // The call runs every time: the arrow's whole expression body, or a statement of the function's own body.
  const calls = body.type === 'statement_block'
    ? (body.children ?? []).flatMap((st) => (st.type === 'expression_statement' || st.type === 'return_statement') ? (st.children ?? []) : [])
    : [body];
  const passesThrough = (call: ASTNode): boolean => {
    const inner = call.type === 'await_expression' ? call.children?.[call.children.length - 1] : call;
    if (inner?.type !== 'call_expression') return false;
    const callee = compact(nodeText(source, inner.children?.[0] ?? inner));
    const args = compact(nodeText(source, inner.children?.[1] ?? inner)).replace(/^\(|\)$/g, '');
    if (saved.has(callee)) return args === names.join(',');
    const via = /^(.*)\.(apply|call)$/.exec(callee);
    if (!via || !saved.has(via[1])) return false;
    const rest = args.slice(args.indexOf(',') + 1);
    if (via[2] === 'call') return args.includes(',') && rest === names.join(',');
    return (names.length === 1 && names[0].startsWith('...') && rest === names[0].slice(3)) || /,arguments$/.test(args);
  };
  // A wrapper that returns anything but the original's own result replaces it (`await orig(...a); return fake;`).
  const returned = body.type === 'statement_block' ? returnedValues(body) : [];
  const resultKept = (call: ASTNode): boolean => body.type !== 'statement_block' || /^console\./.test(target) || returned.includes(call);
  return calls.some((call) => passesThrough(call) && returned.every((v) => v === call) && resultKept(call));
}

/** The values a function body's own `return` statements return (not a nested function's, not a bare `return;`). */
function returnedValues(body: ASTNode): ASTNode[] {
  const out: ASTNode[] = [];
  const walk = (n: ASTNode): void => {
    if (n.type === 'return_statement') {
      const value = n.children?.find((c) => c.type !== 'return' && c.type !== ';');
      if (value) out.push(value);
      return;
    }
    for (const c of n.children ?? []) if (!TS_FUNCTION_SCOPES.has(c.type)) walk(c);
  };
  walk(body);
  return out;
}

/**
 * A parameter list's names as an argument list passes them on: `(fn, ms)` →
 * `fn`, `ms`; `(...args: unknown[])` → `...args` (types and defaults dropped).
 */
function parameterNames(list: string): string[] {
  const inner = list.trim().replace(/^\(|\)$/g, '');
  if (!inner.trim()) return [];
  return inner.split(/,(?![^<>{}[\]()]*[>}\])])/).map((p) => compact(p).replace(/[?]?(?::.*|=.*)$/, '')).filter(Boolean);
}

/** Whether `node` has no enclosing function (it runs at module top level). */
function atTopLevel(node: ASTNode, parents: ReadonlyMap<ASTNode, ASTNode>): boolean {
  for (let p = parents.get(node); p; p = parents.get(p)) if (TS_FUNCTION_SCOPES.has(p.type)) return false;
  return true;
}

/**
 * The TypeScript/JavaScript tampering constructs of one file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns Each process exit, builtin write and import assignment found; empty when there is none.
 */
export function findTsTampering(root: ASTNode, source: string): Tampering[] {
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
      const isExit = callee && compact(nodeText(source, callee)) === 'process.exit';
      if (isExit && !inProcessHandler(n, parents, source) && !atTopLevel(n, parents)) at(n, 'process-exit', 'process.exit');
    } else if (n.type === 'assignment_expression' || n.type === 'augmented_assignment_expression' || n.type === 'update_expression') {
      const left = n.type === 'update_expression' ? n.children?.find((c) => c.type !== '++' && c.type !== '--') : n.children?.[0];
      if (!left) continue;
      const target = compact(nodeText(source, left)).replace(GLOBAL_OBJECTS, '');
      const rootName = target.split(/[.[]/)[0];
      if (left.type === 'identifier' && imported.plain.has(target)) {
        at(n, 'import-assign', target);
      } else if (left.type === 'member_expression' && imported.namespaces.has(rootName)) {
        at(n, 'import-assign', target);
      } else if (BUILTIN_ROOTS.has(rootName) && !declared.has(rootName) && !imported.plain.has(rootName)
        && target.split('.').length <= 2 && !isPolyfill(n, target, parents, source) && !wrapsOriginal(n, target, root, source)) {
        at(n, 'builtin-assign', target);
      }
    }
  }
  return out;
}
