/**
 * TypeScript / JavaScript imported calls: a call or `new` of a binding imported
 * by name or default from a relative module. Read by the shared
 * readers/importedCalls.ts dispatcher.
 */
import type { ASTNode } from '../types.js';
import type { ImportedCall } from '../../facts/calls.js';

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

/**
 * TypeScript / JavaScript: every call or `new` of a binding imported from a relative module.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns Each call with the binding's exported name and module specifier, in source order; empty when none is called.
 */
export function tsImportedCalls(root: ASTNode, source: string): ImportedCall[] {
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
