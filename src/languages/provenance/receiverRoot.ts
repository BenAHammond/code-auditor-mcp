/**
 * Receiver root resolution: the syntax side. Reads a file's bindings and
 * receiver shapes through the language adapter; the plain-data classification
 * of a root (handle / not-handle / unproven) is core/provenance/rootClassification.ts.
 */

import type { AST, LanguageAdapter, ASTNode, DeclaredBinding } from '../types.js';
import { vocabularyOf } from '../vocabulary.js';
import type { Binding, ImportKind } from '../../facts/provenance.js';
import { baseTypeName, splitTopLevel, resolveBinding, bindingMemberPath, splitHeritage, type RootResolutionEnv } from '../../core/provenance/rootClassification.js';

// ── Binding extraction ───────────────────────────────────────────────────────

/** Walk the imports and the adapter's declared bindings and emit *every*
 *  binding with its enclosing scope — no name dedup. `buildBindingEnv` and
 *  `buildBindingScopeIndex` both reduce this list; it is the single source of
 *  truth so the flat map and the scope index cannot drift apart. A name is
 *  `not-handle` because it has no binding here (ambient global), never because
 *  it is on some list. */
function collectBindings(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): DeclaredBinding[] {
  const out: DeclaredBinding[] = [];

  for (const imp of adapter.extractImports(ast)) {
    for (const spec of imp.specifiers) {
      const name = spec.alias ?? spec.name;
      if (!name || name === '*') continue;
      const importKind: ImportKind = spec.isDefault ? 'default' : spec.isNamespace ? 'namespace' : 'named';
      const importedName = importKind === 'named' && spec.alias && spec.alias !== spec.name ? spec.name : undefined;
      out.push({ name, binding: { kind: 'import', source: imp.source, importKind, ...(importedName ? { importedName } : {}), scope: 0 } });
    }
  }

  out.push(...adapter.declaredBindings(ast, sourceCode));

  return out;
}

/** Collapse the full binding list into the flat name-keyed map — first wins
 *  (declaration order). This is the legacy `buildBindingEnv` the classifier
 *  reads when a reference's scope is unknown; the scope-aware `resolveBinding`
 *  prefers `buildBindingScopeIndex` and falls back here for an enclosing scope.
 *
 * @param ast the parsed file AST
 * @param adapter the language adapter (imports + declaration walk)
 * @param sourceCode the file source text
 * @returns the flat name → first-wins binding map */
export function buildBindingEnv(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): Map<string, Binding> {
  const bindings = new Map<string, Binding>();
  for (const { name, binding } of collectBindings(ast, adapter, sourceCode)) {
    if (!bindings.has(name)) bindings.set(name, binding);
  }
  return bindings;
}

/** The scope-keyed binding index: name → (enclosing scope → binding), with *no*
 *  name collapse. The classifier's scope-aware lookup reads this to resolve a
 *  reference to the same-scoped binding when two same-named bindings live in
 *  different functions; a scope with no entry for the name falls back to the
 *  flat `buildBindingEnv` map (a same-name binding in an enclosing scope).
 *
 * @param ast the parsed file AST
 * @param adapter the language adapter (imports + declaration walk)
 * @param sourceCode the file source text
 * @returns name → (enclosing scope → binding), no name collapse */
export function buildBindingScopeIndex(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): Map<string, Map<number, Binding>> {
  const index = new Map<string, Map<number, Binding>>();
  for (const { name, binding } of collectBindings(ast, adapter, sourceCode)) {
    const scope = binding.scope ?? 0;
    let byScope = index.get(name);
    if (!byScope) {
      byScope = new Map();
      index.set(name, byScope);
    }
    if (!byScope.has(scope)) byScope.set(scope, binding);
  }
  return index;
}



/**
 * Interface and type-alias field-type maps (`Env → { DB: 'D1Database' }`) for
 * the member-chain resolution arm (Spec 70 decision B3), from the file's
 * language. A name with a body but no typed fields still yields a (possibly
 * empty) entry, so {@link classifyMemberPath} knows it is a known interface.
 *
 * @param ast the parsed file AST
 * @param adapter the file's language adapter
 * @param sourceCode the file source text
 * @returns a name → field-name → type-text map
 */
export function extractInterfaceFields(ast: AST, adapter: LanguageAdapter, sourceCode: string): Map<string, Map<string, string>> {
  return vocabularyOf(adapter, 'receiverInference').interfaceFields(ast, adapter, sourceCode);
}

/**
 * The base-class text of the class a node sits in (`WorkflowEntrypoint<Env>`),
 * from the file's language; null outside a class or without a base class.
 *
 * @param ast the parsed file AST
 * @param adapter the file's language adapter
 * @param node the node whose enclosing class is sought
 * @param sourceCode the file source text
 * @returns the base-class text, or null
 */
export function findEnclosingClassHeritage(ast: AST, adapter: LanguageAdapter, node: ASTNode, sourceCode: string): string | null {
  return vocabularyOf(adapter, 'receiverInference').enclosingClassHeritage(ast, adapter, node, sourceCode);
}


/**
 * The root name of the type a construction builds: `Database` for
 * `new Database(p)`, `pg` for `new pg.Pool()`.
 * @param node Any node.
 * @param adapter The language adapter that reads constructions and member accesses.
 * @param sourceCode The file's source text.
 * @returns The root name; null when the node is not a construction or its constructed type is not a name or member chain.
 */
export function constructedName(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | null {
  let current = adapter.constructedType(node);
  for (let access = current && adapter.memberAccess(current); access; access = adapter.memberAccess(current)) {
    current = access.object;
  }
  return current && adapter.isIdentifier(current) ? adapter.getNodeText(current, sourceCode) : null;
}

/**
 * Get the callee of a call expression: a bare name, a member access, or a
 * call (`f()(x)`). The adapter's callTarget reads it, so `await fn<T>(…)`,
 * which TypeScript parses with the callee `await fn`, still gives `fn`.
 * @param node The call-expression node whose callee to extract.
 * @param adapter The language adapter that reads the call's shape.
 * @returns The callee node; null when the callee is some other expression, or the node is not a call.
 */
export function getCallExpressionCallee(node: ASTNode, adapter: LanguageAdapter): ASTNode | null {
  const callee = adapter.callTarget(node)?.callee;
  if (!callee) return null;
  return adapter.isIdentifier(callee) || adapter.memberAccess(callee) || adapter.callTarget(callee)
    ? callee
    : null;
}

/**
 * True when the identifier `name`, an argument of the member call `call`, is
 * the call's own receiver root — `db.all.bind(db)` (Function.prototype.bind on
 * a handle method), any `h.m(h)`: that argument is the handle, not SQL. The
 * root is the identifier the callee's member chain starts from (through
 * groupings, `await` and type assertions, as each language's shapes name
 * them); a chain rooted in a call has none.
 *
 * @param call the call_expression node
 * @param name the argument identifier's text
 * @param adapter the language adapter used to read the call
 * @param sourceCode the file source text
 * @returns true when `name` is the receiver root
 */
export function isReceiverRootArgument(call: ASTNode, name: string, adapter: LanguageAdapter, sourceCode: string): boolean {
  const callee = getCallExpressionCallee(call, adapter);
  if (!callee || !adapter.memberAccess(callee)) return false;
  let root: ASTNode | null = callee;
  while (root && !adapter.isIdentifier(root)) {
    root = adapter.memberAccess(root)?.object
      ?? adapter.groupedExpression(root)
      ?? adapter.awaitedExpression(root)
      ?? adapter.assertedExpression(root);
  }
  return !!root && adapter.getNodeText(root, sourceCode) === name;
}

/**
 * Resolve a member/selector chain to its root identifier name (the leftmost
 * segment, descending through call expressions for builder chains). Returns the
 * bare name (`"db"` for `db.select().from()`, `"page"` for `page.locator()`), or
 * `null` when the root is a literal (array/object/string) or otherwise not an
 * identifier.
 *
 * @param callee the member/selector/identifier expression to resolve
 * @param adapter the language adapter used to read children and text
 * @param sourceCode the file source text for reading node text
 * @returns the leftmost identifier name, or null for a non-identifier root
 */
export function resolveReceiverRoot(
  callee: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string | null {
  let current: ASTNode = callee;
  for (;;) {
    // `(db).query`, `(await db).query` and `pools['main'].query` call through the handle's root.
    const inner = adapter.groupedExpression(current) ?? adapter.awaitedExpression(current) ?? adapter.indexedObject(current);
    if (inner) { current = inner; continue; }
    const access = adapter.memberAccess(current);
    if (!access) break;
    // When the object is `this`/`super`, the receiver's root is the property of
    // THIS member expression — the first segment after `this` (`env` in
    // `this.env.DB`, `ctx` in `this.ctx.storage.sql`), not the method at the end.
    if (adapter.isSelfReference(access.object)) return access.property || null;
    current = access.object;
  }

  const target = adapter.callTarget(current);
  if (target) return target.callee ? resolveReceiverRoot(target.callee, adapter, sourceCode) : null;

  if (adapter.isIdentifier(current)) {
    return adapter.getNodeText(current, sourceCode);
  }

  return null;
}

// ── Form-3 this-field type heritage (Spec 70 Q3) ─────────────────────────────


