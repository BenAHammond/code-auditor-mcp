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

/** A local name, with the bytes it is in scope over: from the end of its declaration to the end of its block. */
interface LocalName { name: string; from: number; to: number }

/** The nodes whose leading identifiers declare locals: parameters, `:=`, `var`/`const` specs, `range` variables. */
const DECLARING = new Set(['parameter_declaration', 'variadic_parameter_declaration', 'short_var_declaration', 'range_clause', 'var_spec', 'const_spec']);
/** The nodes that bound a local's scope: a block, the statements whose header declares (`for`, `if`, `switch`), and a case clause (its body is no block). */
const SCOPES = new Set(['block', 'for_statement', 'if_statement', 'expression_switch_statement', 'type_switch_statement', 'select_statement',
  'expression_case', 'type_case', 'default_case', 'communication_case']);
const FUNCTION_SCOPES = new Set([...FUNCTION_TYPES, 'func_literal']);
/** FUNCTION_SCOPES plus a function type (`func(strings []string) bool`), whose parameter names declare nothing. */
const SIGNATURE_OWNERS = new Set([...FUNCTION_SCOPES, 'function_type']);

/** The innermost ancestor of one of `types`, or undefined. */
function innermost(ancestors: readonly ASTNode[], types: ReadonlySet<string>): ASTNode | undefined {
  for (let i = ancestors.length - 1; i >= 0; i--) if (types.has(ancestors[i].type)) return ancestors[i];
  return undefined;
}

/**
 * Every local a Go file declares, with where it is in scope. Go's rule: a
 * local is in scope from the end of its declaration to the end of the
 * innermost block (or `for`/`if`/`switch` header) holding it, and a parameter
 * or named result over its function's body only, so `func get(url *url.URL)`
 * still names the package in its signature; a parameter of a function type
 * (`keep func(strings []string) bool`) declares nothing. Inside that span a local named
 * like an imported package (`for _, url := range urls`) shadows it. A type
 * switch's alias (`switch ioutil := x.(type)`) is in scope over every case, and
 * a `select` receive's (`case ioutil := <-ch:`) over its own case.
 */
function localNames(root: ASTNode, source: string): LocalName[] {
  const out: LocalName[] = [];
  const ancestors: ASTNode[] = [];
  const declared = (ids: readonly ASTNode[], from: number, scope: ASTNode | undefined): void => {
    if (scope) for (const id of ids) if (id.type === 'identifier') out.push({ name: nodeText(source, id), from, to: scope.range[1] });
  };
  const walk = (n: ASTNode): void => {
    // The names opening a type switch or a receive: an alias `:=` declares, or (a receive) an
    // assignment `x = <-ch`, whose target is a local already, since no variable can share an
    // imported package's name; either way the name is not the package there.
    const left = n.children?.[0];
    if ((n.type === 'type_switch_statement' || n.type === 'receive_statement') && left?.type === 'expression_list') {
      declared(left.children ?? [], left.range[1], n.type === 'type_switch_statement' ? n : innermost(ancestors, SCOPES));
    }
    if (DECLARING.has(n.type)) {
      const left = n.type === 'short_var_declaration' || n.type === 'range_clause' ? n.children?.[0] : n;
      const ids = left?.type === 'expression_list' ? left.children ?? [] : left === n ? (n.children ?? []).filter((c) => c.type === 'identifier') : left ? [left] : [];
      const isParameter = n.type === 'parameter_declaration' || n.type === 'variadic_parameter_declaration';
      const owner = isParameter ? innermost(ancestors, SIGNATURE_OWNERS) : undefined;
      const fn = owner?.type === 'function_type' ? undefined : owner;
      const body = fn?.children?.find((c) => c.type === 'block');
      const block = isParameter ? body : innermost(ancestors, SCOPES);
      if (block) {
        const from = isParameter ? block.range[0] : n.range[1];
        for (const id of ids) if (id.type === 'identifier') out.push({ name: nodeText(source, id), from, to: block.range[1] });
      }
    }
    ancestors.push(n);
    for (const c of n.children ?? []) walk(c);
    ancestors.pop();
  };
  walk(root);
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
  const shadows = localNames(root, source);
  for (const [n, locals, parent] of nodes(root)) {
    // A package name only where no local of that name is in scope.
    const at = n.range[0];
    const pkgOf = (name: string): string | undefined =>
      (shadows.some((l) => l.name === name && l.from <= at && at < l.to) ? undefined : pkgs.get(name));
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
