/**
 * The provenance-free half of TypeScript within-file provenance: structural reads
 * of a file's AST and source that run once at parse time (imports of DB and
 * validator packages, local function names, own and class calls, wrapper shapes,
 * expression descriptors). Nothing here decides whether a receiver is a DB
 * handle — that is `identifyHandle`'s job, which the classify half in
 * `provenance.ts` folds — so this module must not import `handleIdentification`
 * (that import made the two modules a cycle).
 */
import type { AST, LanguageAdapter, ASTNode } from '../types.js';
import { DB_PACKAGES, handleTypesForPackage } from '../provenance/tsEcosystem.js';
import { buildBindingEnv, extractInterfaceFields, getCallExpressionCallee, constructedName } from '../provenance/receiverRoot.js';
import { stripSqlQuotes } from '../provenance/sqlLiteral.js';
import type { TsExpressionDescriptor, FileScopedProvenanceExtract, PropagationRule, OwnCall, ClassCall, ForwardingCall } from '../provenance/tsExpressionDescriptor.js';
import type { ProvenanceEvidence } from '../provenanceEvidence.js';

/** Check if a module specifier matches a DB package (exact or subpath). */
function matchesDBPackage(specifier: string): boolean {
  return [...DB_PACKAGES].some(
    (pkg) => specifier === pkg || specifier.startsWith(pkg + '/'),
  );
}

/**
 * The base npm package name of a module specifier — `pg` for `pg`/`pg/lib`,
 * `@neondatabase/serverless` for `@neondatabase/serverless` and its subpaths,
 * `mysql2` for `mysql2/promise`. Used to stamp {@link ProvenanceEvidence.packageName}
 * with the exact key `dialectForPackage` maps, so a subpath import still resolves
 * to its driver's dialect.
 */
function basePackageName(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.slice(0, 2).join('/');
  }
  return specifier.split('/')[0];
}

/**
 * Extract the identifiers imported from any package matched by `matchesPackage`.
 * An import like `import Database from 'better-sqlite3'` produces `Database` as
 * provenanced with reason "package". Shared by the DB and validator variants,
 * which differ only in the package predicate.
 *
 * `handleTypesFor` is the Decision A type filter. It maps a matched specifier to
 * the package's handle-name set, or `undefined` when the caller wants no type
 * filter (the validator variant — a validator package's every export is a
 * validator). When the set is present, a *named* import seeds only if its
 * original export name (`spec.name`, not the local alias) is in the set; a
 * default or namespace import seeds unconditionally, because a DB package's
 * default/namespace *is* its handle and tree-sitter records no original export
 * name for a default import to match. This is what stops
 * `import { KVNamespace } from '@cloudflare/workers-types'` from seeding while
 * `import { D1Database }` still does.
 *
 * @param ast
 * @param adapter
 * @param matchesPackage
 * @param handleTypesFor
 * @returns
 */
export function extractProvenancedImports(
  ast: AST,
  adapter: LanguageAdapter,
  matchesPackage: (specifier: string) => boolean,
  handleTypesFor: (specifier: string) => ReadonlySet<string> | undefined = () => undefined,
): Map<string, ProvenanceEvidence> {
  const seedMap = new Map<string, ProvenanceEvidence>();
  const imports = adapter.extractImports(ast);

  for (const imp of imports) {
    const specifier = imp.source;
    if (!matchesPackage(specifier)) continue;

    const handleTypes = handleTypesFor(specifier);
    for (const spec of imp.specifiers) {
      // Decision A: a named import seeds only when the package's manifest lists
      // the original export name as a handle. Default/namespace imports seed
      // unconditionally (see the doc above).
      if (handleTypes && !spec.isDefault && !spec.isNamespace && !handleTypes.has(spec.name)) continue;

      const localName = spec.alias ?? spec.name;
      const label = spec.isDefault
        ? `default import from ${specifier}`
        : spec.isNamespace
          ? `namespace import from ${specifier}`
          : `named import from ${specifier}`;

      // Don't overwrite existing evidence (first import wins for dedup)
      if (!seedMap.has(localName)) {
        seedMap.set(localName, {
          identifier: localName,
          reason: 'package',
          source: label,
          chain: [],
          packageName: basePackageName(specifier),
        });
      }
    }
  }

  return seedMap;
}

/**
 * Extract all DB-provenanced identifiers from a file's import statements.
 *
 * @param ast the parsed source file
 * @param adapter the language adapter providing import extraction
 * @returns a map of local identifier → DB-provenance evidence
 */
export function extractDBProvenancedImports(
  ast: AST,
  adapter: LanguageAdapter,
): Map<string, ProvenanceEvidence> {
  return extractProvenancedImports(ast, adapter, matchesDBPackage, handleTypesForPackage);
}

/**
 * Names of functions *declared in this file* — named function declarations,
 * method definitions, and arrow/function expressions bound to a variable.
 * S5f consults this to refuse to forward a provenanced argument through a local
 * function: the local function's own return is resolved by
 * `detectDbReturningFunctions` (returned construction), not by
 * the "it takes a handle, so it must return one" heuristic that is only sound
 * for *external* factories like `enhancePrisma(PrismaClient)`. The raw
 * schema-usage producer reads it too: a bare callee that can carry learned SQL
 * parameter positions is declared here or imported.
 *
 * @param ast the parsed file AST
 * @param adapter the language adapter used to walk nodes
 * @param sourceCode the file source text
 * @returns the declared function names
 */
export function collectLocalFunctionNames(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): Set<string> {
  const names = new Set<string>();
  walkAST(ast.root, (node) => {
    if (FUNCTION_NODE_TYPES.has(node.type)) {
      const name = adapter.getNodeName(node);
      if (name) names.add(name);
      return;
    }
    if (node.type === 'variable_declarator') {
      const { nameNode, valueNode } = splitVariableDeclarator(node, adapter);
      if (!nameNode || !valueNode) return;
      const vt = valueNode.type;
      if (vt === 'arrow_function' || vt === 'function_expression' || vt === 'generator_function') {
        for (const n of extractPatternNames(nameNode, adapter, sourceCode)) names.add(n);
      }
    }
  });
  return names;
}

// ═══════════════════════════════════════════════════════════════════════════
// Propagation helpers
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Split a variable_declarator into its name and value child nodes.
 * @param node - The `variable_declarator` node.
 * @param adapter - The language adapter that reads its children.
 * @returns The name or pattern node and the initializer node; either is null when absent.
 */
export function splitVariableDeclarator(
  node: ASTNode,
  adapter: LanguageAdapter,
): {
  nameNode: ASTNode | null;
  valueNode: ASTNode | null;
} {
  const children = adapter.getChildren(node);
  let nameNode: ASTNode | null = null;
  let valueNode: ASTNode | null = null;
  let pastEquals = false;

  for (const child of children) {
    if (child.type === '=' || child.type === 'equals') {
      pastEquals = true;
      continue;
    }
    if (child.type === ':') continue;
    if (child.type === 'type_annotation') continue;

    if (!pastEquals && !nameNode) {
      // First non-syntax child is the name/pattern
      if (
        child.type === 'identifier' ||
        child.type === 'object_pattern' ||
        child.type === 'array_pattern'
      ) {
        nameNode = child;
      }
    } else if ((pastEquals || nameNode) && !valueNode) {
      // First non-syntax child after `=` or after the name is the value. Both
      // grammars collapse here: with an explicit `=` child (`pastEquals`) the
      // value follows it; without one (e.g. TypeScript tree-sitter), the
      // expression after the name is the value.
      if (child.type !== 'type_annotation') {
        valueNode = child;
      }
    }
  }

  return { nameNode, valueNode };
}

/**
 * Extract all variable names from a destructuring or identifier pattern.
 *   - identifier → [name]
 *   - object_pattern → [prop1, prop2, ...] rule 4
 *   - array_pattern → [elem1, elem2, ...] rule 5
 * @param node - The identifier or destructuring pattern node.
 * @param adapter - The language adapter that reads children and node text.
 * @param sourceCode - The file's source text.
 * @returns Every name the pattern binds, in source order.
 */
export function extractPatternNames(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string[] {
  const names: string[] = [];
  collectPatternNames(node, adapter, sourceCode, names);
  return names;
}

/** Recursively collect identifier names from a destructuring pattern node. */
function collectPatternNames(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  names: string[],
): void {
  if (node.type === 'identifier') {
    const name = adapter.getNodeText(node, sourceCode);
    if (name) names.push(name);
    return;
  }

  if (node.type === 'object_pattern') {
    for (const child of adapter.getChildren(node)) {
      if (child.type === '{' || child.type === '}' || child.type === ',') continue;
      if (child.type === 'shorthand_property_identifier') {
        const name = adapter.getNodeText(child, sourceCode);
        if (name) names.push(name);
      } else if (child.type === 'pair_pattern') {
        // pair_pattern children: [property, value] — collect from value side
        const pairChildren = adapter.getChildren(child);
        if (pairChildren.length >= 2) {
          collectPatternNames(pairChildren[1], adapter, sourceCode, names);
        }
      } else if (child.type === 'rest_pattern') {
        collectChildren(child, adapter, sourceCode, names);
      } else {
        collectPatternNames(child, adapter, sourceCode, names);
      }
    }
    return;
  }

  if (node.type === 'array_pattern') {
    for (const child of adapter.getChildren(node)) {
      if (child.type === '[' || child.type === ']' || child.type === ',') continue;
      collectPatternNames(child, adapter, sourceCode, names);
    }
    return;
  }

  // assignment_pattern — default value in destructuring, collect from left side
  if (node.type === 'assignment_pattern') {
    const children = adapter.getChildren(node);
    if (children.length >= 1) {
      collectPatternNames(children[0], adapter, sourceCode, names);
    }
  }
}

function collectChildren(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  names: string[],
): void {
  for (const child of adapter.getChildren(node)) {
    if (child.type === 'identifier') {
      const name = adapter.getNodeText(child, sourceCode);
      if (name) names.push(name);
    } else {
      collectChildren(child, adapter, sourceCode, names);
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// AST Walking
// ═══════════════════════════════════════════════════════════════════════════

/** A callback `walkAST` calls on every node with its parent. */
export type ASTVisitor = (node: ASTNode, parent: ASTNode | null) => void;

/**
 * Depth-first walk of the AST, calling the visitor for each node.
 * @param root - The node the walk starts at (visited first, with a null parent).
 * @param visitor - Called on every node with its parent.
 */
export function walkAST(root: ASTNode, visitor: ASTVisitor): void {
  function walk(node: ASTNode, parent: ASTNode | null): void {
    visitor(node, parent);
    for (const child of node.children ?? []) {
      walk(child, node);
    }
  }
  walk(root, null);
}

// ═══════════════════════════════════════════════════════════════════════════
// Provenance Context (the combined result consumed by analyzers)
// ═══════════════════════════════════════════════════════════════════════════

/** Function-node types whose bodies may define a DB wrapper. */
export const FUNCTION_NODE_TYPES = new Set([
  'function_declaration',
  'function_expression',
  'arrow_function',
  'method_definition',
  'generator_function_declaration',
  'generator_function',
]);

/**
 * The descriptors of every `return` expression in `fn` — the same projection
 * `extractTsWithinFileProvenance` carries as `returningFunctions[].returnExprs`.
 * @param fn - The function node.
 * @param adapter - The language adapter that reads children.
 * @param sourceCode - The file's source text.
 * @returns One descriptor per `return` with an argument, in walk order.
 */
export function describeReturnExpressions(fn: ASTNode, adapter: LanguageAdapter, sourceCode: string): TsExpressionDescriptor[] {
  const returnExprs: TsExpressionDescriptor[] = [];
  walkAST(fn, (n) => {
    if (n.type !== 'return_statement') return;
    const arg = adapter.getChildren(n).find((c) => c.type !== 'return');
    if (!arg) return;
    returnExprs.push(describeTsExpression(arg, adapter, sourceCode));
  });
  return returnExprs;
}

/** Class-node types that may wrap a DB handle (Spec 69 §10 — cross-file anchor). */
export const WRAPPER_CLASS_TYPES = new Set([
  'class_declaration',
  'abstract_class_declaration',
  'class',
]);

/**
 * Collect `call_expression`/`new_expression` nodes within a class body, descending
 * through method bodies but never into nested classes or nested function
 * declarations (so an inner function's DB op doesn't make the class a wrapper).
 * @param cls - The class node.
 * @param adapter - The language adapter that reads children.
 * @returns The class's own call and `new` expressions, in walk order.
 */
export function collectClassCallExpressions(cls: ASTNode, adapter: LanguageAdapter): ASTNode[] {
  const expressions: ASTNode[] = [];
  const NESTED_SKIP = new Set([
    'class_declaration',
    'abstract_class_declaration',
    'class',
    'function_declaration',
    'function_expression',
    'arrow_function',
    'generator_function_declaration',
    'generator_function',
  ]);
  const walk = (node: ASTNode): void => {
    for (const child of adapter.getChildren(node)) {
      if (NESTED_SKIP.has(child.type)) continue;
      if (child.type === 'call_expression' || child.type === 'new_expression') {
        expressions.push(child);
      }
      walk(child);
    }
  };
  walk(cls);
  return expressions;
}

/**
 * Collect call_expression nodes within `fn`'s body, not descending into nested
 * function declarations/expressions (so an inner function's DB op doesn't make
 * the outer function look like a wrapper).
 * @param fn - The function node.
 * @param adapter - The language adapter that reads children.
 * @returns The function's own call expressions, in walk order.
 */
export function collectOwnCallExpressions(fn: ASTNode, adapter: LanguageAdapter): ASTNode[] {
  const calls: ASTNode[] = [];
  const walk = (node: ASTNode): void => {
    for (const child of adapter.getChildren(node)) {
      if (FUNCTION_NODE_TYPES.has(child.type)) continue;
      if (child.type === 'call_expression') calls.push(child);
      walk(child);
    }
  };
  walk(fn);
  return calls;
}

/**
 * The {@link OwnCall} projection of `fn`'s own calls (nested functions excluded):
 * each callee's descriptor, whether it is a D1 REST fetch, and — in a function a
 * bare call reaches — the parameter it sends as a member call's SQL argument
 * ({@link handleSinkParam}). Shared by the extract and the legacy wrapper
 * learner, so the two read one projection.
 *
 * @param fn the function node
 * @param adapter the language adapter used to walk the body
 * @param sourceCode the file source text
 * @returns one entry per own call, in walk order
 */
export function describeOwnCalls(fn: ASTNode, adapter: LanguageAdapter, sourceCode: string): OwnCall[] {
  const params = isBareCallableFunction(fn) ? functionParameterNames(fn, adapter, sourceCode) : [];
  return collectOwnCallExpressions(fn, adapter).map((call) => {
    const callee = getCallExpressionCallee(call, adapter);
    const sqlParam = params.length > 0 ? handleSinkParam(call, params, adapter, sourceCode) : null;
    return {
      callee: callee ? describeTsExpression(callee, adapter, sourceCode) : null,
      isD1Rest: isD1RestCall(call, adapter, sourceCode),
      ...(sqlParam !== null ? { sqlParam } : {}),
    };
  });
}

/**
 * True when a bare call reaches `fn` by its name: a function declaration, or a
 * function/arrow expression bound to a variable (`const q = async (sql) => …`).
 * A method or an object-property function is reached through its receiver
 * (`store.all(sql)`), where a learned SQL position is never read.
 */
export function isBareCallableFunction(fn: ASTNode): boolean {
  if (fn.type === 'function_declaration' || fn.type === 'generator_function_declaration') return true;
  return (fn.type === 'arrow_function' || fn.type === 'function_expression') && fn.parent?.type === 'variable_declarator';
}

/**
 * True when the identifier `name`, an argument of the member call `call`, is
 * the call's own receiver root — `db.all.bind(db)` (Function.prototype.bind on
 * a handle method), any `h.m(h)`: that argument is the handle, not SQL. The
 * root is the identifier the callee's member chain starts from (through
 * parentheses, `await` and non-null assertions); a chain rooted in a call has
 * none.
 *
 * @param call the call_expression node
 * @param name the argument identifier's text
 * @param adapter the language adapter used to read the call
 * @param sourceCode the file source text
 * @returns true when `name` is the receiver root
 */
export function isReceiverRootArgument(
  call: ASTNode,
  name: string,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  const callee = getCallExpressionCallee(call, adapter);
  if (!callee || (callee.type !== 'member_expression' && callee.type !== 'selector_expression')) return false;
  let root: ASTNode | undefined = adapter.getChildren(callee)[0];
  while (root && root.type !== 'identifier') {
    if (root.type !== 'member_expression' && root.type !== 'selector_expression' && root.type !== 'parenthesized_expression' && root.type !== 'await_expression' && root.type !== 'non_null_expression') return false;
    root = adapter.getChildren(root).find((c) => c.type !== '(' && c.type !== 'await');
  }
  return !!root && adapter.getNodeText(root, sourceCode) === name;
}

/**
 * The position among `params` of the parameter a member call sends as its SQL
 * argument — the argument `resolveQuerySql` reads: the call has no string or
 * template argument, and its first identifier argument names the parameter
 * (`db.prepare(sql)`, `env.DB.prepare(sql)`). A call on a statement an earlier
 * call in its chain built (`db.prepare(x).bind(p)`) takes bind values, not SQL,
 * so it is not a sink; nor is the receiver's own root passed back to it
 * (`db.all.bind(db)`). Null when the call sends no parameter as SQL.
 *
 * @param call the call_expression node
 * @param params the enclosing function's parameter names ({@link functionParameterNames})
 * @param adapter the language adapter used to read the call
 * @param sourceCode the file source text
 * @returns the parameter position, or null
 */
export function handleSinkParam(
  call: ASTNode,
  params: readonly (string | null)[],
  adapter: LanguageAdapter,
  sourceCode: string,
): number | null {
  const callee = getCallExpressionCallee(call, adapter);
  if (!callee || (callee.type !== 'member_expression' && callee.type !== 'selector_expression')) return null;
  // A call on a call's result (`db.prepare(x).bind(p)`) is not a sink.
  let root: ASTNode | undefined = adapter.getChildren(callee)[0];
  while (root && root.type !== 'identifier') {
    if (root.type === 'call_expression') return null;
    if (root.type !== 'member_expression' && root.type !== 'parenthesized_expression' && root.type !== 'await_expression' && root.type !== 'non_null_expression') break;
    root = adapter.getChildren(root).find((c) => c.type !== '(' && c.type !== 'await');
  }
  const args = adapter.getChildren(call).find((c) => c.type === 'arguments');
  if (!args) return null;
  let first: ASTNode | null = null;
  for (const arg of adapter.getChildren(args)) {
    if (arg.type === 'string' || arg.type === 'template_string') return null;
    if (!first && arg.type === 'identifier') first = arg;
  }
  if (!first) return null;
  const name = adapter.getNodeText(first, sourceCode);
  if (isReceiverRootArgument(call, name, adapter, sourceCode)) return null;
  const i = params.indexOf(name);
  return i >= 0 ? i : null;
}

/**
 * True when `call` is a `fetch(...)` to the Cloudflare D1 HTTP query API
 * (`…/d1/database/<id>/query`). That endpoint is specific enough that a match
 * is conclusive evidence the surrounding function is a D1 wrapper.
 *
 * @param call the candidate call-expression node
 * @param adapter the language adapter used to read the callee and arguments
 * @param sourceCode the file source text for reading node text
 * @returns true when the call names `fetch` with a literal `/d1/database/` URL
 */
export function isD1RestCall(call: ASTNode, adapter: LanguageAdapter, sourceCode: string): boolean {
  if (adapter.getNodeType(call) !== 'call_expression') return false;
  const callee = getCallExpressionCallee(call, adapter);
  if (!callee) return false;

  // The callee must *name* fetch: a bare `fetch(…)` identifier, or a member
  // `….fetch(…)` whose property node is `fetch`. Reading the property node (not
  // the callee's whole text) keeps a string inside a subscript/argument from
  // being read as the method name.
  const calleeType = adapter.getNodeType(callee);
  if (calleeType === 'identifier') {
    if (adapter.getNodeText(callee, sourceCode) !== 'fetch') return false;
  } else if (calleeType === 'member_expression' || calleeType === 'selector_expression') {
    if (extractMemberExpressionProperty(callee, adapter, sourceCode) !== 'fetch') return false;
  } else {
    return false;
  }

  // The URL is the first string/template-literal argument. A non-literal first
  // argument (`fetch(makeUrl(…))`) abstains — the value fetch receives is the
  // *result* of that call, not a literal, so there is no URL to read.
  const args = adapter.getChildren(call).find((c) => adapter.getNodeType(c) === 'arguments');
  if (!args) return false;
  for (const arg of adapter.getChildren(args)) {
    const t = adapter.getNodeType(arg);
    if (t === '(' || t === ')' || t === ',') continue;
    if (t === 'string' || t === 'template_string') {
      return (adapter.getNodeText(arg, sourceCode) ?? '').includes('/d1/database/');
    }
    break; // first argument is not a literal — abstain
  }
  return false;
}

/**
 * The names of a function's formal parameters, in order — null at a position
 * whose parameter is not a plain name (a destructuring pattern, a rest element).
 *
 * @param fn the function node
 * @param adapter the language adapter used to read the parameter nodes
 * @param sourceCode the file source text
 * @returns one entry per formal parameter
 */
export function functionParameterNames(fn: ASTNode, adapter: LanguageAdapter, sourceCode: string): (string | null)[] {
  const params = adapter.getChildren(fn).find((c) => c.type === 'formal_parameters');
  if (!params) {
    // `x => …` — a single bare identifier parameter.
    const first = adapter.getChildren(fn)[0];
    return fn.type === 'arrow_function' && first?.type === 'identifier' ? [adapter.getNodeText(first, sourceCode)] : [];
  }
  const names: (string | null)[] = [];
  for (const p of adapter.getChildren(params)) {
    if (p.type === '(' || p.type === ')' || p.type === ',' || p.type === 'comment') continue;
    let target: ASTNode | undefined = p;
    if (p.type === 'required_parameter' || p.type === 'optional_parameter' || p.type === 'assignment_pattern') {
      target = adapter.getChildren(p).find((c) => c.type !== 'accessibility_modifier' && c.type !== 'readonly' && c.type !== 'override_modifier');
    }
    names.push(target?.type === 'identifier' ? adapter.getNodeText(target, sourceCode) : null);
  }
  return names;
}

/**
 * The bare calls anywhere in `fn`'s body — closures included — that pass one of
 * `fn`'s own parameters as an argument: the callee's name and each argument's
 * position among those parameters (null when it names none). A nested function
 * that declares a parameter of the same name shadows it inside its body. The
 * forwarding sink `propagateForwardedSqlParams` reads; the same projection serves
 * the extract (`wrapperFunctions[].forwards`) and the legacy mirror.
 *
 * @param fn the function node
 * @param adapter the language adapter used to walk the body
 * @param sourceCode the file source text
 * @returns the forwarding calls (empty when none)
 */
export function forwardingCalls(fn: ASTNode, adapter: LanguageAdapter, sourceCode: string): ForwardingCall[] {
  const params = functionParameterNames(fn, adapter, sourceCode);
  if (params.every((p) => p === null)) return [];
  const out: ForwardingCall[] = [];
  const visit = (node: ASTNode, visible: readonly (string | null)[]): void => {
    for (const child of adapter.getChildren(node)) {
      let inner = visible;
      if (FUNCTION_NODE_TYPES.has(child.type)) {
        const shadowed = new Set(functionParameterNames(child, adapter, sourceCode));
        inner = visible.map((p) => (p !== null && shadowed.has(p) ? null : p));
        if (inner.every((p) => p === null)) continue;
      } else if (child.type === 'call_expression') {
        const callee = getCallExpressionCallee(child, adapter);
        const args = adapter.getChildren(child).find((c) => c.type === 'arguments');
        if (callee?.type === 'identifier' && args) {
          const paramArgs: (number | null)[] = [];
          for (const arg of adapter.callArguments(child)) {
            const i = arg.type === 'identifier' ? visible.indexOf(adapter.getNodeText(arg, sourceCode)) : -1;
            paramArgs.push(i >= 0 ? i : null);
          }
          if (paramArgs.some((i) => i !== null)) out.push({ callee: adapter.getNodeText(callee, sourceCode), paramArgs });
        }
      }
      visit(child, inner);
    }
  };
  for (const child of adapter.getChildren(fn)) {
    if (child.type !== 'formal_parameters') visit(child, params);
  }
  return out;
}

/**
 * The positions of `fn`'s parameters that its own body sends to the database as
 * SQL through a D1 REST request: an identifier naming a parameter, as the value
 * of a `sql` key (`{ sql: p }`, or shorthand `{ sql }`) in an object literal
 * inside the init argument of an {@link isD1RestCall} fetch. Nested functions
 * are not the wrapper's own body and are skipped. Purely syntactic — the same
 * reading serves both provenance mirrors (learnWrapperNames here, and the
 * extract's `wrapperFunctions[].sqlParams`).
 *
 * @param fn the function node
 * @param adapter the language adapter used to walk the body
 * @param sourceCode the file source text
 * @returns the sorted, distinct parameter positions (empty when none)
 */
export function wrapperSqlParams(fn: ASTNode, adapter: LanguageAdapter, sourceCode: string): number[] {
  const params = functionParameterNames(fn, adapter, sourceCode);
  if (params.length === 0) return [];
  const positions = new Set<number>();
  const credit = (name: string): void => {
    const i = params.indexOf(name);
    if (i >= 0) positions.add(i);
  };
  const visit = (node: ASTNode): void => {
    for (const child of adapter.getChildren(node)) {
      if (FUNCTION_NODE_TYPES.has(child.type)) continue;
      if (child.type === 'shorthand_property_identifier' && adapter.getNodeText(child, sourceCode) === 'sql') {
        credit('sql');
        continue;
      }
      if (child.type === 'pair') {
        const [key, value] = adapter.getChildren(child).filter((c) => c.type !== ':');
        const keyText = key ? stripSqlQuotes(adapter.getNodeText(key, sourceCode) ?? '') : '';
        if (keyText === 'sql' && value?.type === 'identifier') credit(adapter.getNodeText(value, sourceCode));
      }
      visit(child);
    }
  };
  for (const call of collectOwnCallExpressions(fn, adapter)) {
    if (!isD1RestCall(call, adapter, sourceCode)) continue;
    for (const arg of adapter.callArguments(call).slice(1)) visit(arg);
  }
  return [...positions].sort((a, b) => a - b);
}

/**
 * Extract the property name from a member expression node.
 * For `db.prepare` → "prepare", for `db.sql.prepare` → "prepare"
 *
 * @param node the member/selector expression node
 * @param adapter the language adapter, whose memberAccess reads the shape
 * @param _sourceCode unused: the syntax tree carries the property text; kept so existing callers need no change
 * @returns the property name, or `null` for anything that is not a member access
 */
export function extractMemberExpressionProperty(
  node: ASTNode,
  adapter: LanguageAdapter,
  _sourceCode: string,
): string | null {
  return adapter.memberAccess(node)?.property ?? null;
}

// ═══════════════════════════════════════════════════════════════════════════
// TS within-file-provenance split — the extract arm (Spec 70 Item 4 / Item 3)
// ═══════════════════════════════════════════════════════════════════════════
//
// `extractTsWithinFileProvenance` projects everything `computeTsWithinFileProvenance`
// reads from a single file's AST into a serializable `FileScopedProvenanceExtract`
// (see tsExpressionDescriptor.ts). The classify arm re-runs the fixed point over the
// projection with no AST. The two are pinned byte-identical by the parity spec.
//
// Every helper below is the *structural* half — provenance-free — so it may run at
// extract time. The semantic half (which name resolves to which evidence) is
// deferred to classify, where the provenance map is known.

/** Project an `await` expression: the first non-`await` child carries the value. */
function describeAwaitExpression(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): TsExpressionDescriptor {
  for (const child of adapter.getChildren(node)) {
    if (child.type === 'await') continue;
    return { kind: 'await', operand: describeTsExpression(child, adapter, sourceCode) };
  }
  return { kind: 'await', operand: null };
}

/** Project a `new` expression: the leftmost identifier of its constructor. */
function describeNewExpression(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): TsExpressionDescriptor {
  return { kind: 'new', ctorName: constructedName(node, adapter, sourceCode) };
}

/** Project a call expression: the callee (via `getCallExpressionCallee`) + its args. */
function describeCallExpression(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): TsExpressionDescriptor {
  const calleeNode = getCallExpressionCallee(node, adapter);
  const callee = calleeNode ? describeTsExpression(calleeNode, adapter, sourceCode) : null;
  const args = adapter.callArguments(node).map((arg) => describeTsExpression(arg, adapter, sourceCode));
  return { kind: 'call', callee, args };
}

/** Project a member expression: receiver (object) + property + full source text. */
function describeMemberExpression(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): TsExpressionDescriptor {
  const children = adapter.getChildren(node);
  const receiver = children[0] ? describeTsExpression(children[0], adapter, sourceCode) : null;
  let property: string | null = null;
  for (const child of children) {
    if (child.type === 'property_identifier' || child.type === 'field_identifier') {
      property = adapter.getNodeText(child, sourceCode);
      break;
    }
  }
  return { kind: 'member', receiver, property, text: adapter.getNodeText(node, sourceCode) };
}

/**
 * Project a value-expression node into a {@link TsExpressionDescriptor}. Mirrors
 * the *structural* dispatch of `tryPropagateFromExpression`: `await` → `new` →
 * `call` → `identifier` → `member`, and anything else collapses to `unproven`.
 */
function describeTsExpression(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): TsExpressionDescriptor {
  switch (node.type) {
    case 'await_expression':
      return describeAwaitExpression(node, adapter, sourceCode);
    case 'new_expression':
      return describeNewExpression(node, adapter, sourceCode);
    case 'call_expression':
      return describeCallExpression(node, adapter, sourceCode);
    case 'identifier':
      return { kind: 'identifier', name: adapter.getNodeText(node, sourceCode) };
    case 'member_expression':
      return describeMemberExpression(node, adapter, sourceCode);
    default:
      return { kind: 'unproven' };
  }
}

/** Child types excluded when locating a class-field initializer: its name, decorators, modifiers and type. */
const CLASS_FIELD_EXCLUDED = new Set([
  'property_identifier',
  'decorator',
  'accessibility_modifier',
  'private',
  'public',
  'protected',
  'static',
  'readonly',
  'abstract',
  'type_annotation',
]);

/**
 * The file's single-file propagation rules (spec R1), in `walkAST` pre-order:
 * each variable declarator, default parameter, class field and
 * `this.<field> = …` assignment, with its value described as plain data.
 * @param ast - The file's parsed AST.
 * @param adapter - The TypeScript adapter.
 * @param sourceCode - The file's source text.
 * @returns The rules propagateProvenanceFromExtract runs to a fixed point.
 */
export function extractTsPropagationRules(ast: AST, adapter: LanguageAdapter, sourceCode: string): PropagationRule[] {
  const propagationRules: PropagationRule[] = [];
  walkAST(ast.root, (node, parent) => {
    if (node.type === 'variable_declarator') {
      const { nameNode, valueNode } = splitVariableDeclarator(node, adapter);
      if (!nameNode) return;
      const names = extractPatternNames(nameNode, adapter, sourceCode);
      const value = valueNode ? describeTsExpression(valueNode, adapter, sourceCode) : null;
      propagationRules.push({ kind: 'variable-declarator', names, value });
      return;
    }

    if (node.type === 'assignment_pattern' && parent?.type === 'formal_parameters') {
      const children = adapter.getChildren(node);
      if (children.length < 2 || children[0].type !== 'identifier') return;
      propagationRules.push({
        kind: 'default-parameter',
        name: adapter.getNodeText(children[0], sourceCode),
        value: describeTsExpression(children[1], adapter, sourceCode),
      });
      return;
    }

    if (node.type === 'public_field_definition') {
      const children = adapter.getChildren(node);
      const nameChild = children.find((c) => c.type === 'property_identifier');
      if (!nameChild) return;
      const valueChild = children.find((c) => !CLASS_FIELD_EXCLUDED.has(c.type));
      if (!valueChild) return;
      propagationRules.push({
        kind: 'class-field',
        field: adapter.getNodeText(nameChild, sourceCode),
        value: describeTsExpression(valueChild, adapter, sourceCode),
      });
      return;
    }

    if (node.type === 'assignment_expression') {
      const children = adapter.getChildren(node);
      const lhs = children.find(
        (c) => c.type === 'member_expression' || c.type === 'selector_expression',
      );
      if (!lhs) return;
      const lhsChildren = adapter.getChildren(lhs);
      const obj = lhsChildren.find((c) => c.type === 'this' || c.type === 'super');
      if (!obj) return;
      const prop = lhsChildren.find(
        (c) => c.type === 'property_identifier' || c.type === 'field_identifier',
      );
      if (!prop) return;
      const fieldName = adapter.getNodeText(prop, sourceCode);
      if (!fieldName) return;
      const rhs = children[children.length - 1];
      if (!rhs || rhs.type === 'member_expression' || rhs.type === 'selector_expression') return;
      propagationRules.push({
        kind: 'member-assignment',
        field: fieldName,
        value: describeTsExpression(rhs, adapter, sourceCode),
      });
      return;
    }
  });
  return propagationRules;
}

/**
 * Project a single file's AST into the serializable {@link FileScopedProvenanceExtract}
 * that `classifyTsWithinFileProvenance` re-runs the provenance fixed point over.
 *
 * Everything here is provenance-free (structural reads of the AST + source text),
 * so it can run once at parse time and be carried as a file fact. The semantic
 * resolution — which name a value resolves to under the current provenance map —
 * is deferred to the classify arm.
 * @param ast - The file's parsed AST.
 * @param adapter - The language adapter (drives the walk + node-text reads).
 * @param sourceCode - The file's source text (for structural reads).
 * @returns The provenance-free `FileScopedProvenanceExtract` projection.
 */
export function extractTsWithinFileProvenance(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): FileScopedProvenanceExtract {
  const seeds = extractDBProvenancedImports(ast, adapter);
  const localFunctions = collectLocalFunctionNames(ast, adapter, sourceCode);
  const bindings = buildBindingEnv(ast, adapter, sourceCode);
  const interfaceFields = extractInterfaceFields(ast, adapter, sourceCode);

  const propagationRules = extractTsPropagationRules(ast, adapter, sourceCode);

  // ── Wrapper functions, wrapper classes, returning functions ────────────────
  // One `findNodes` pass for functions (wrappers + returning) and one for classes,
  // matching the order `detectDbWrappers` / `detectDbReturningFunctions` consume.
  const wrapperFunctions: { name: string; ownCalls: OwnCall[]; sqlParams?: number[]; forwards?: ForwardingCall[] }[] = [];
  const returningFunctions: { name: string; returnExprs: TsExpressionDescriptor[] }[] = [];

  const functionNodes = adapter.findNodes(ast, {
    custom: (n: ASTNode) => FUNCTION_NODE_TYPES.has(n.type),
  });
  for (const fn of functionNodes) {
    const name = adapter.getNodeName(fn);
    if (!name) continue;

    const ownCalls = describeOwnCalls(fn, adapter, sourceCode);
    const sqlParams = wrapperSqlParams(fn, adapter, sourceCode);
    const forwards = forwardingCalls(fn, adapter, sourceCode);
    wrapperFunctions.push({
      name,
      ownCalls,
      ...(sqlParams.length > 0 ? { sqlParams } : {}),
      ...(forwards.length > 0 ? { forwards } : {}),
    });

    returningFunctions.push({ name, returnExprs: describeReturnExpressions(fn, adapter, sourceCode) });
  }

  const wrapperClasses: { name: string; classCalls: ClassCall[] }[] = [];
  const classNodes = adapter.findNodes(ast, {
    custom: (n: ASTNode) => WRAPPER_CLASS_TYPES.has(n.type),
  });
  for (const cls of classNodes) {
    const name = adapter.getNodeName(cls);
    if (!name) continue;
    const classCalls: ClassCall[] = collectClassCallExpressions(cls, adapter).map((expr) => {
      if (adapter.constructedType(expr)) {
        return { kind: 'new', ctorName: constructedName(expr, adapter, sourceCode) };
      }
      const calleeNode = getCallExpressionCallee(expr, adapter);
      return {
        kind: 'call',
        callee: calleeNode ? describeTsExpression(calleeNode, adapter, sourceCode) : null,
        isD1Rest: isD1RestCall(expr, adapter, sourceCode),
      };
    });
    wrapperClasses.push({ name, classCalls });
  }

  return { seeds, bindings, localFunctions, propagationRules, wrapperFunctions, wrapperClasses, returningFunctions, interfaceFields };
}

// ── Reverse assignment graph (receiver inference, R2) ────────────────────────

/** Bundled state for the reverse assignment-graph builders. */
interface AssignmentGraphContext {
  graph: Map<string, ASTNode>;
  adapter: LanguageAdapter;
  sourceCode: string;
}

/**
 * Build a reverse assignment graph from the AST.
 * Maps variable name → the *node* of its initializer expression (not its text,
 * so the trace can walk it structurally rather than regex over a string).
 * Handles: const/let/var declarations, parameter defaults, class fields.
 * @param ast - The file's parsed AST.
 * @param adapter - The TypeScript adapter.
 * @param sourceCode - The file's source text.
 * @returns Each assigned name with its first initializer node; empty when the file assigns nothing.
 */
export function buildTsAssignmentGraph(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): Map<string, ASTNode> {
  const ctx: AssignmentGraphContext = {
    graph: new Map<string, ASTNode>(),
    adapter,
    sourceCode,
  };

  walkAST(ast.root, (node, parent) => {
    recordVariableDeclarator(node, ctx);
    recordParameterDefault(node, parent, ctx);
    recordClassField(node, ctx);
  });

  return ctx.graph;
}

/** Record `const/let/var x = <expr>` into the assignment graph. */
function recordVariableDeclarator(
  node: ASTNode,
  ctx: AssignmentGraphContext,
): void {
  if (node.type !== 'variable_declarator') return;
  const { nameNode, valueNode } = splitVariableDeclarator(node, ctx.adapter);
  if (!nameNode || !valueNode) return;
  const names = extractPatternNames(nameNode, ctx.adapter, ctx.sourceCode);
  for (const name of names) {
    if (!ctx.graph.has(name)) ctx.graph.set(name, valueNode);
  }
}

/** Record parameter defaults (`function foo(x = <expr>)`) into the graph. */
function recordParameterDefault(
  node: ASTNode,
  parent: ASTNode | null,
  ctx: AssignmentGraphContext,
): void {
  if (node.type !== 'assignment_pattern' || parent?.type !== 'formal_parameters') {
    return;
  }
  const children = ctx.adapter.getChildren(node);
  if (children.length < 2) return;
  const leftNode = children[0];
  const rightNode = children[1];
  if (!ctx.adapter.isIdentifier(leftNode)) return;
  const paramName = ctx.adapter.getNodeText(leftNode, ctx.sourceCode);
  if (!ctx.graph.has(paramName)) ctx.graph.set(paramName, rightNode);
}

/** Record class-field initializers (`fieldName = <expr>`) into the graph. */
function recordClassField(
  node: ASTNode,
  ctx: AssignmentGraphContext,
): void {
  if (node.type !== 'public_field_definition') {
    return;
  }
  const children = ctx.adapter.getChildren(node);
  const nameChild = children.find((c) => c.type === 'property_identifier');
  const valueChild = children.find(
    (c) =>
      c.type !== 'property_identifier' &&
      c.type !== 'decorator' &&
      c.type !== 'private' &&
      c.type !== 'public' &&
      c.type !== 'protected' &&
      c.type !== 'static' &&
      c.type !== 'readonly' &&
      c.type !== 'abstract' &&
      c.type !== '=',
  );
  if (!nameChild || !valueChild) return;
  const fieldName = ctx.adapter.getNodeText(nameChild, ctx.sourceCode);
  if (!ctx.graph.has(fieldName)) ctx.graph.set(fieldName, valueChild);
}
