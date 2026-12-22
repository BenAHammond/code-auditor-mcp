/**
 * The calls a file makes to bindings imported from other modules (TS/JS named
 * and default imports of relative modules; Go package selectors). The
 * deprecated-call producer resolves each to its declaration's note.
 */
import type { ASTNode } from '../types.js';
import type { ImportedCall } from '../../facts/calls.js';

export type { ImportedCall } from '../../facts/calls.js';

const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);
const unquote = (s: string): string => s.replace(/^[`'"]|[`'"]$/g, '');

/** Every node under `n`, depth first. */
function* nodes(n: ASTNode): Generator<ASTNode> {
  yield n;
  for (const c of n.children ?? []) yield* nodes(c);
}

/**
 * TS/JS local name → {imported, specifier} for named and default imports of relative modules.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns Each imported binding's exported name and module specifier.
 */
export function tsBindings(root: ASTNode, source: string): Map<string, { imported: string; specifier: string }> {
  const out = new Map<string, { imported: string; specifier: string }>();
  for (const stmt of root.children ?? []) {
    if (stmt.type !== 'import_statement') continue;
    const from = stmt.children?.find((c) => c.type === 'string');
    const specifier = from ? unquote(textOf(source, from)) : '';
    if (!specifier.startsWith('.')) continue;
    for (const n of nodes(stmt)) {
      if (n.type === 'import_specifier') {
        const ids = (n.children ?? []).filter((c) => c.type === 'identifier');
        if (ids.length) out.set(textOf(source, ids[ids.length - 1]), { imported: textOf(source, ids[0]), specifier });
      } else if (n.type === 'import_clause') {
        const def = n.children?.find((c) => c.type === 'identifier');
        if (def) out.set(textOf(source, def), { imported: 'default', specifier });
      }
    }
  }
  return out;
}

/** Go package name in scope → import path (an explicit alias, else the path's last element). */
function goBindings(root: ASTNode, source: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of nodes(root)) {
    if (n.type !== 'import_spec') continue;
    const pathNode = n.children?.find((c) => /string/.test(c.type));
    if (!pathNode) continue;
    const importPath = unquote(textOf(source, pathNode));
    const alias = n.children?.find((c) => c.type === 'package_identifier');
    const name = alias ? textOf(source, alias) : importPath.split('/').filter((s) => !/^v\d+$/.test(s)).pop() ?? importPath;
    if (name !== '_' && name !== '.') out.set(name, importPath);
  }
  return out;
}

/**
 * Every call (and TS `new`) of a binding imported from another module.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @returns The calls, in source order.
 */
export function findImportedCalls(root: ASTNode, source: string, language: string): ImportedCall[] {
  return (IMPORTED_CALL_READERS[language] ?? tsImportedCalls)(root, source);
}

/** Go: a `pkg.Func(…)` call whose operand names an imported package. */
function goImportedCalls(root: ASTNode, source: string): ImportedCall[] {
  const out: ImportedCall[] = [];
  const pkgs = goBindings(root, source);
  for (const n of nodes(root)) {
    if (n.type !== 'call_expression') continue;
    const callee = n.children?.[0];
    if (callee?.type !== 'selector_expression') continue;
    const [operand, , field] = callee.children ?? [];
    const importPath = operand?.type === 'identifier' ? pkgs.get(textOf(source, operand)) : undefined;
    if (!importPath || !field) continue;
    out.push({ imported: textOf(source, field), specifier: importPath, construct: textOf(source, callee), line: n.location.start.line, column: n.location.start.column + 1 });
  }
  return out;
}

/** TypeScript / JavaScript: a call or `new` of an imported binding. */
function tsImportedCalls(root: ASTNode, source: string): ImportedCall[] {
  const out: ImportedCall[] = [];
  const bindings = tsBindings(root, source);
  for (const n of nodes(root)) {
    if (n.type !== 'call_expression' && n.type !== 'new_expression') continue;
    const callee = n.type === 'new_expression' ? n.children?.find((c) => c.type === 'identifier') : n.children?.[0];
    if (callee?.type !== 'identifier') continue;
    const bound = bindings.get(textOf(source, callee));
    if (bound) out.push({ ...bound, construct: textOf(source, callee), line: n.location.start.line, column: n.location.start.column + 1 });
  }
  return out;
}

/** Each language's reader; a language with none of its own is read as TypeScript. */
const IMPORTED_CALL_READERS: Readonly<Record<string, (root: ASTNode, source: string) => ImportedCall[]>> = { go: goImportedCalls };
