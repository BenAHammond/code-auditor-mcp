/**
 * Go imported calls: a `pkg.Func(…)` call whose operand names an imported
 * package, and a method call on a value whose type the enclosing function
 * proves comes from an imported package (`s *pkg.T`, `s := pkg.New()`). Read
 * by the shared readers/importedCalls.ts dispatcher.
 */
import type { ASTNode } from '../types.js';
import type { ImportedCall } from '../../facts/calls.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { rawImportMap } from './goResolution.js';
import { nodeText } from '../astText.js';
import { goLocals } from './goLocals.js';
import type { GoLocalType } from '../../facts/functionIndex.js';


/** A function or method declaration: the scope whose locals `goLocals` proves. */
const FUNCTION_TYPES = new Set(['function_declaration', 'method_declaration']);

/**
 * Every node under `n`, depth first, each with the proven locals of its
 * enclosing function and its parent node. A closure may redeclare a name, so inside one no local
 * is proven.
 */
function* nodes(
  n: ASTNode, locals: Record<string, GoLocalType> | null = null, parent: ASTNode | null = null,
): Generator<[ASTNode, Record<string, GoLocalType> | null, ASTNode | null]> {
  const scope = FUNCTION_TYPES.has(n.type) ? goLocals(n) : n.type === 'func_literal' ? null : locals;
  yield [n, scope, parent];
  for (const c of n.children ?? []) yield* nodes(c, scope, n);
}

/** `pkg.Name` split into the package and an exported name, or null. */
const qualified = (text: string): [string, string] | null => {
  const m = /^(\w+)\.([A-Z]\w*)$/.exec(text);
  return m ? [m[1], m[2]] : null;
};

/**
 * The imported declaration a method call on a proven local names: `T.Method`
 * when the local's type is `pkg.T` or `*pkg.T`, `Fn().Method` when it holds
 * the first result of `pkg.Fn(…)`. Null when the local's type is not proven or
 * not from an imported package.
 */
function methodOfImportedType(local: GoLocalType | undefined, method: string, pkgs: Map<string, string>): { imported: string; specifier: string } | null {
  if (!local) return null;
  const typed = 'type' in local;
  const from = typed ? qualified(local.type.replace(/^\*/, '')) : qualified(local.from);
  const specifier = from ? pkgs.get(from[0]) : undefined;
  if (!from || !specifier) return null;
  return { imported: typed ? `${from[1]}.${method}` : `${from[1]}().${method}`, specifier };
}

/**
 * Go: every `pkg.Func(…)` call whose operand names an imported package, every
 * method call on a local whose proven type comes from one, every `pkg.Name`
 * used as a value (a variable, a constant, a function passed along), and every
 * `pkg.T` named as a type.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns Each call with the declaration's name (`Func`, `T.Method` or `Fn().Method`) and the package's import path, in source order; empty when the file calls no imported package.
 */
export function goImportedCalls(root: ASTNode, source: string): ImportedCall[] {
  const out: ImportedCall[] = [];
  // Package name in scope (an alias, else goimports' default name) → import path.
  const pkgs = rawImportMap(getRawNode(root));
  for (const [n, locals, parent] of nodes(root)) {
    // `pkg.Name` used as a value, not called: a variable, a constant, or a
    // function passed along (staticcheck SA1019 judges every use).
    if (n.type === 'selector_expression' && !(parent?.type === 'call_expression' && parent.children?.[0] === n)) {
      const [operand, , field] = n.children ?? [];
      const importPath = operand?.type === 'identifier' && field ? pkgs.get(nodeText(source, operand)) : undefined;
      if (importPath && field) {
        out.push({ imported: nodeText(source, field), specifier: importPath, construct: nodeText(source, n), line: n.location.start.line, column: n.location.start.column + 1 });
      }
      continue;
    }
    // `pkg.T` in a type position: a declaration, parameter, composite literal or assertion.
    if (n.type === 'qualified_type') {
      const [pkg, , type] = n.children ?? [];
      const importPath = pkg && type ? pkgs.get(nodeText(source, pkg)) : undefined;
      if (importPath && type) {
        out.push({ imported: nodeText(source, type), specifier: importPath, construct: nodeText(source, n), line: n.location.start.line, column: n.location.start.column + 1 });
      }
      continue;
    }
    if (n.type !== 'call_expression') continue;
    const callee = n.children?.[0];
    if (callee?.type !== 'selector_expression') continue;
    const [operand, , field] = callee.children ?? [];
    if (operand?.type !== 'identifier' || !field) continue;
    const name = nodeText(source, operand);
    const importPath = pkgs.get(name);
    const target = importPath
      ? { imported: nodeText(source, field), specifier: importPath }
      : methodOfImportedType(locals?.[name], nodeText(source, field), pkgs);
    if (!target) continue;
    out.push({ ...target, construct: nodeText(source, callee), line: n.location.start.line, column: n.location.start.column + 1 });
  }
  return out;
}
