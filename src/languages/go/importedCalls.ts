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
  n: ASTNode, source: string, locals: Record<string, GoLocalType> | null = null, parent: ASTNode | null = null, declared: ReadonlySet<string> = NONE,
): Generator<[ASTNode, Record<string, GoLocalType> | null, ASTNode | null, ReadonlySet<string>]> {
  const scope = FUNCTION_TYPES.has(n.type) ? goLocals(n) : n.type === 'func_literal' ? null : locals;
  const names = FUNCTION_TYPES.has(n.type) || n.type === 'func_literal' ? new Set([...declared, ...declaredNames(n, source)]) : declared;
  yield [n, scope, parent, names];
  for (const c of n.children ?? []) yield* nodes(c, source, scope, n, names);
}

const NONE: ReadonlySet<string> = new Set();
/** The nodes whose leading identifiers a Go function declares: parameters, `:=`, `var`/`const` specs, `range` variables. */
const DECLARING = new Set(['parameter_declaration', 'variadic_parameter_declaration', 'short_var_declaration', 'range_clause', 'var_spec', 'const_spec']);

/**
 * Every name a Go function declares anywhere in its body (a closure's
 * included): a local named like an imported package (`for _, user := range
 * users`) shadows it, so `user.Name` there is a field, not the package's name.
 */
function declaredNames(fn: ASTNode, source: string): Set<string> {
  const out = new Set<string>();
  const walk = (n: ASTNode): void => {
    if (DECLARING.has(n.type)) {
      const left = n.type === 'short_var_declaration' || n.type === 'range_clause' ? n.children?.[0] : n;
      const ids = left?.type === 'expression_list' ? left.children ?? [] : left === n ? (n.children ?? []).filter((c) => c.type === 'identifier') : left ? [left] : [];
      for (const id of ids) if (id.type === 'identifier') out.add(nodeText(source, id));
    }
    for (const c of n.children ?? []) walk(c);
  };
  walk(fn);
  return out;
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
  for (const [n, locals, parent, declared] of nodes(root, source)) {
    // A package name only where no local of that name shadows it.
    const pkgOf = (name: string): string | undefined => (declared.has(name) ? undefined : pkgs.get(name));
    // `pkg.Name` used as a value, not called: a variable, a constant, or a
    // function passed along (staticcheck SA1019 judges every use).
    if (n.type === 'selector_expression' && !(parent?.type === 'call_expression' && parent.children?.[0] === n)) {
      const [operand, , field] = n.children ?? [];
      const importPath = operand?.type === 'identifier' && field ? pkgOf(nodeText(source, operand)) : undefined;
      if (importPath && field) {
        out.push({ imported: nodeText(source, field), specifier: importPath, construct: nodeText(source, n), line: n.location.start.line, column: n.location.start.column + 1 });
      }
      continue;
    }
    // `pkg.T` in a type position: a declaration, parameter, composite literal or assertion.
    if (n.type === 'qualified_type') {
      const [pkg, , type] = n.children ?? [];
      const importPath = pkg && type ? pkgOf(nodeText(source, pkg)) : undefined;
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
    const importPath = pkgOf(name);
    const target = importPath
      ? { imported: nodeText(source, field), specifier: importPath }
      : methodOfImportedType(locals?.[name], nodeText(source, field), pkgs);
    if (!target) continue;
    out.push({ ...target, construct: nodeText(source, callee), line: n.location.start.line, column: n.location.start.column + 1 });
  }
  return out;
}
