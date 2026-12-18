/**
 * A catch that drops the error and returns a safe-looking default around I/O —
 * `try { return await db.query(sql) } catch { return [] }` — so a failed read
 * looks like an empty result. CWE-390 (Detection of Error Condition Without
 * Action); the shape follows SonarJS S2486 (a caught error with zero
 * references), narrowed to a body that is only `return <default>` and to a try
 * that does I/O, so a pure parse fallback (`JSON.parse`) is not reported.
 *
 * I/O in the try is an `await`, a `fetch(…)` call, or a call through a binding
 * imported from a Node I/O module (`fs`, `fs/promises`, `child_process`, `net`,
 * `http`, `https`, `dns`). Go has no catch: its counterpart,
 * `if err != nil { return nil }`, is `nil-error-return`.
 */
import type { ASTNode } from '../languages/types.js';

/** One catch that returns a default and drops the error. */
export interface DroppedError {
  /** The line of the default `return` (what an edit to the catch adds). */
  line: number;
  column: number;
  /** The returned default as written, e.g. `[]`. */
  value: string;
  /** The I/O construct in the try, e.g. `await` or `fs.readFile`. */
  io: string;
}

const IO_MODULES = new Set(['fs', 'fs/promises', 'child_process', 'net', 'http', 'https', 'dns', 'dns/promises']);
const FUNCTIONS = new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function_declaration']);
const DEFAULT_LEAVES = new Set(['null', 'undefined', 'number']);

const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);

/** Every node under `n` that is not inside a nested function. */
function* body(n: ASTNode): Generator<ASTNode> {
  for (const c of n.children ?? []) {
    yield c;
    if (!FUNCTIONS.has(c.type)) yield* body(c);
  }
}

/** Local names bound by imports or requires of Node I/O modules. */
function ioBindings(root: ASTNode, source: string): Set<string> {
  const names = new Set<string>();
  const fromModule = (spec: string): boolean => IO_MODULES.has(spec.replace(/^node:/, ''));
  for (const n of body(root)) {
    if (n.type === 'import_statement') {
      const from = n.children?.find((c) => c.type === 'string');
      if (!from || !fromModule(textOf(source, from).slice(1, -1))) continue;
      for (const id of body(n)) if (id.type === 'identifier') names.add(textOf(source, id));
    } else if (n.type === 'variable_declarator') {
      const value = n.children?.[n.children.length - 1];
      const m = value ? /^require\(\s*['"]([^'"]+)['"]\s*\)$/.exec(textOf(source, value)) : null;
      if (!m || !fromModule(m[1])) continue;
      const target = n.children?.[0];
      if (target) for (const id of [target, ...body(target)]) if (id.type === 'identifier' || id.type === 'shorthand_property_identifier_pattern') names.add(textOf(source, id));
    }
  }
  return names;
}

/** The I/O construct a try block performs, or undefined. */
function ioIn(block: ASTNode, source: string, io: ReadonlySet<string>): string | undefined {
  for (const n of body(block)) {
    if (n.type === 'await_expression') return 'await';
    if (n.type !== 'call_expression') continue;
    const callee = n.children?.[0];
    if (!callee) continue;
    const name = textOf(source, callee).replace(/\s+/g, '');
    const root = name.split(/[.(]/)[0];
    if (name === 'fetch' || io.has(root)) return name.split('(')[0];
  }
  return undefined;
}

/**
 * Whether `n` is a stand-in value: a number, `null`/`undefined`, a token-like
 * string, `[]` or `{}`. A boolean is not: `return false` is a probe's or a
 * success flag's answer, which tells the caller it failed. Nor is a string with
 * whitespace: a sentence addressed to a reader reports the failure.
 */
function isDefault(n: ASTNode, source: string): boolean {
  if (DEFAULT_LEAVES.has(n.type)) return true;
  if (n.type === 'string') return !/\s/.test(textOf(source, n).slice(1, -1));
  if (n.type === 'identifier') return textOf(source, n) === 'undefined';
  if (n.type === 'template_string') return !(n.children ?? []).some((c) => c.type === 'template_substitution') && !/\s/.test(textOf(source, n).slice(1, -1));
  if (n.type === 'array' || n.type === 'object') return !(n.children ?? []).some((c) => !['[', ']', '{', '}', ','].includes(c.type));
  if (n.type === 'unary_expression') return /^-\s*\d/.test(textOf(source, n));
  return false;
}

/**
 * Every catch in one parsed TS/JS file that drops the error and returns a
 * default around I/O.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The catches, in source order.
 */
export function findDroppedErrors(root: ASTNode, source: string): DroppedError[] {
  const io = ioBindings(root, source);
  const out: DroppedError[] = [];
  const visit = (n: ASTNode): void => {
    if (n.type === 'try_statement') check(n);
    for (const c of n.children ?? []) visit(c);
  };
  const check = (tryNode: ASTNode): void => {
    const tryBlock = tryNode.children?.find((c) => c.type === 'statement_block');
    const handler = tryNode.children?.find((c) => c.type === 'catch_clause');
    const block = handler?.children?.find((c) => c.type === 'statement_block');
    if (!tryBlock || !handler || !block) return;
    const statements = (block.children ?? []).filter((c) => c.type !== '{' && c.type !== '}');
    if (statements.length !== 1 || statements[0].type !== 'return_statement') return;
    const ret = statements[0];
    const value = (ret.children ?? []).find((c) => c.type !== 'return' && c.type !== ';');
    if (!value || !isDefault(value, source)) return;
    const binding = handler.children?.find((c) => c.type === 'identifier');
    if (binding && textOf(source, value) === textOf(source, binding)) return;
    const construct = ioIn(tryBlock, source, io);
    if (!construct) return;
    out.push({ line: ret.location.start.line, column: ret.location.start.column + 1, value: textOf(source, value), io: construct });
  };
  visit(root);
  return out;
}
