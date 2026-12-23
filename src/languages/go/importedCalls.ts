/**
 * Go imported calls: a `pkg.Func(…)` call whose operand names an imported
 * package. Read by the shared readers/importedCalls.ts dispatcher.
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
 * Go: every `pkg.Func(…)` call whose operand names an imported package.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns Each call with the function's name and the package's import path, in source order; empty when the file calls no imported package.
 */
export function goImportedCalls(root: ASTNode, source: string): ImportedCall[] {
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
