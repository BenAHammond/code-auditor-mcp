/**
 * Go imported calls: a `pkg.Func(…)` call whose operand names an imported
 * package. Read by the shared readers/importedCalls.ts dispatcher.
 */
import type { ASTNode } from '../types.js';
import type { ImportedCall } from '../../facts/calls.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { rawImportMap } from './goResolution.js';

const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);

/** Every node under `n`, depth first. */
function* nodes(n: ASTNode): Generator<ASTNode> {
  yield n;
  for (const c of n.children ?? []) yield* nodes(c);
}

/**
 * Go: every `pkg.Func(…)` call whose operand names an imported package.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns Each call with the function's name and the package's import path, in source order; empty when the file calls no imported package.
 */
export function goImportedCalls(root: ASTNode, source: string): ImportedCall[] {
  const out: ImportedCall[] = [];
  // Package name in scope (an alias, else goimports' default name) → import path.
  const pkgs = rawImportMap(getRawNode(root));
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
