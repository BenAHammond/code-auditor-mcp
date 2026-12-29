/**
 * TypeScript's answers to the file-symbols reader: a `throw` raises; a method
 * is non-public by its accessibility modifier or a `#`/`_` name; an arrow or
 * function expression passed as an argument, a JSX value or an IIFE is an
 * inline callable; and the class's `instanceof` targets, skipping a caught
 * value narrowed by class.
 */
import type { ASTNode, LanguageAdapter } from '../types.js';
import type { FileSymbolSyntax } from '../readers/fileSymbols.js';
import { walkAST } from '../adapterBridge.js';

/** True when the subtree holds a `throw` statement. */
function raises(node: ASTNode): boolean {
  let found = false;
  walkAST(node, (n) => { if (n.type === 'throw_statement') found = true; });
  return found;
}

// ── Documentation skip signals ────────────────────────────────────────────────

/**
 * True when a method is non-public: an accessibility modifier of `private` /
 * `protected`, or a `#`-prefixed (JS private) / `_`-prefixed (convention) name.
 * This is the R1.2 signal `method-documentation` and the method arm of the
 * function/param/return skip use. Computed here because it reads the AST node's
 * children and name, which the rule cannot reach once the tree is freed.
 */
function isNonPublicMethod(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): boolean {
  const type = adapter.getNodeType(node);
  if (type !== 'method_definition' && type !== 'public_field_definition') {
    return false;
  }

  if (node.children) {
    for (const child of node.children) {
      const childType = adapter.getNodeType(child);
      if (
        childType === 'accessibility_modifier' ||
        childType === 'private' ||
        childType === 'protected'
      ) {
        const text = adapter.getNodeText(child, sourceCode).trim();
        if (text === 'private' || text === 'protected') {
          return true;
        }
      }
    }
  }

  const propName = getMethodName(node, adapter, sourceCode);
  if (propName && (propName.startsWith('#') || propName.startsWith('_'))) {
    return true;
  }

  return false;
}

/** The name of a method-definition node (property_identifier, identifier, or `#name`'s private_property_identifier). */
function getMethodName(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string | null {
  if (node.children) {
    for (const child of node.children) {
      const type = adapter.getNodeType(child);
      if (type === 'property_identifier' || type === 'identifier' || type === 'private_property_identifier') {
        return adapter.getNodeText(child, sourceCode).trim();
      }
    }
  }
  return null;
}

/**
 * True when the node is an anonymous arrow/function expression used as a call
 * argument, JSX attribute value, object/array literal passed as an argument, or
 * an IIFE (R1.1 — inline callables are skipped, not downgraded). Computed here:
 * the rule cannot reach the parent chain once the tree is freed.
 */
function isAnonymousOrCallback(node: ASTNode, adapter: LanguageAdapter): boolean {
  const nodeType = adapter.getNodeType(node);
  const parent = adapter.getParent(node);
  if (!parent) return false;

  const parentType = adapter.getNodeType(parent);

  if (
    nodeType === 'arrow_function' ||
    nodeType === 'function_expression' ||
    nodeType === 'generator_function'
  ) {
    if (isInlineInCallArguments(parent, adapter)) return true;
    if (isJsxAttributeValue(parentType)) return true;
    if (parentType === 'call_expression' && isIifeCallee(node, parent)) return true;
  }

  return false;
}

/** (a)/(c) — true when `parent` positions the inline callable as a call argument. */
function isInlineInCallArguments(parent: ASTNode, adapter: LanguageAdapter): boolean {
  const parentType = adapter.getNodeType(parent);
  if (parentType === 'arguments') return true;

  if (parentType === 'pair') {
    const gp = adapter.getParent(parent);
    if (gp && (adapter.getNodeType(gp) === 'object' || adapter.getNodeType(gp) === 'object_pattern')) {
      const ggp = adapter.getParent(gp);
      return !!(ggp && adapter.getNodeType(ggp) === 'arguments');
    }
  }

  if (parentType === 'array') {
    const gp = adapter.getParent(parent);
    return !!(gp && adapter.getNodeType(gp) === 'arguments');
  }

  return false;
}

/** (b) — true when the parent type is a JSX attribute/expression value. */
function isJsxAttributeValue(parentType: string): boolean {
  return (
    parentType === 'jsx_expression' ||
    parentType === 'jsx_attribute' ||
    parentType === 'jsx_self_closing_element' ||
    parentType === 'jsx_opening_element'
  );
}

/** (d) — true when `node` is the callee (not an argument) of the call expression. */
function isIifeCallee(node: ASTNode, parent: ASTNode): boolean {
  const fnChild = getFirstChildOfType(parent, [
    'arrow_function',
    'function_expression',
    'function',
    'identifier',
    'member_expression',
    'call_expression',
  ]);
  if (!fnChild) return false;
  return (
    fnChild.location.start.line === node.location.start.line &&
    fnChild.location.start.column === node.location.start.column
  );
}

/** The first child node matching one of the given types. */
function getFirstChildOfType(node: ASTNode, types: string[]): ASTNode | null {
  if (!node.children) return null;
  for (const child of node.children) {
    if (types.includes(child.type)) {
      return child;
    }
  }
  return null;
}

/** The non-builtin `instanceof` target names in the class body. The rule
 *  resolves these against the corpus-wide class declarations to separate a
 *  genuine OCP `instanceof` (a domain type) from an Error-subclass
 *  catch-dispatch, which is not an extensibility signal.
 *
 *  An `instanceof` whose subject is a catch clause's bound parameter (or a
 *  local aliasing it inside that catch) is skipped outright: narrowing a caught
 *  value by class is the language's only typed-catch idiom, not a type switch
 *  over the class's own domain. This is syntactic, so it holds even when the
 *  target's `extends Error` chain does not resolve (e.g. a diff-scoped run whose
 *  resolution fact lacks the error's declaring file). A domain `instanceof`
 *  inside a catch on a non-caught subject still counts. */
function extractInstanceofTargets(
  classNode: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  isBound: (name: string) => boolean,
): string[] {
  const targets = new Set<string>();
  walkAST(classNode, (node) => {
    if (node.type !== 'binary_expression') return;
    const text = adapter.getNodeText(node, sourceCode);
    const m = /\binstanceof\s+([A-Za-z_$][\w$]*)/.exec(text);
    if (!m || !isBound(m[1])) return;
    if (isCaughtValueSubject(node, classNode, (n) => adapter.getNodeText(n, sourceCode))) return;
    targets.add(m[1]);
  });
  return [...targets];
}

/** Expression wrappers that do not change which value is tested:
 *  `(e)`, `e as T`, `e!`, `<T>e`, `e satisfies T`. */
const TRANSPARENT_WRAPPERS = new Set([
  'parenthesized_expression', 'as_expression', 'non_null_expression',
  'type_assertion', 'satisfies_expression',
]);

/** Strip transparent wrappers down to the tested expression. */
function unwrapOperand(node: ASTNode | undefined): ASTNode | undefined {
  let cur = node;
  while (cur && TRANSPARENT_WRAPPERS.has(cur.type)) {
    cur = cur.children?.find((c) => c.type !== '(' && c.type !== ')' && c.type !== '!' && c.type !== '<');
  }
  return cur;
}

const FUNCTION_SCOPE_TYPES = new Set([
  'arrow_function', 'function_expression', 'function_declaration', 'function',
  'method_definition', 'generator_function', 'generator_function_declaration',
]);

/** True when a function node declares `name` among its parameters (any
 *  identifier in its parameter list, or the bare arrow parameter). Over-matching
 *  (e.g. a default value naming it) only makes the exemption stop — the
 *  conservative direction. */
function declaresParam(fn: ASTNode, name: string, text: (n: ASTNode) => string): boolean {
  for (const child of fn.children ?? []) {
    if (child.type === 'identifier' && fn.type === 'arrow_function' && text(child) === name) return true;
    if (child.type !== 'formal_parameters') continue;
    let found = false;
    walkAST(child, (n) => { if (!found && n.type === 'identifier' && text(n) === name) found = true; });
    if (found) return true;
  }
  return false;
}

/** The names bound to the caught value in a catch clause: its parameter plus
 *  any `const/let/var x = <param>` (transitively, in source order) inside its
 *  body. Empty for a destructured or parameterless catch. */
function caughtNames(catchClause: ASTNode, text: (n: ASTNode) => string): Set<string> {
  const names = new Set<string>();
  const param = catchClause.children?.find((c) => c.type === 'identifier');
  if (!param) return names;
  names.add(text(param));
  const body = catchClause.children?.find((c) => c.type === 'statement_block');
  if (!body) return names;
  walkAST(body, (n) => {
    if (n.type !== 'variable_declarator') return;
    const [id, ...rest] = n.children ?? [];
    if (id?.type !== 'identifier') return;
    const value = unwrapOperand(rest.find((c) => c.type !== '=' && c.type !== 'type_annotation'));
    if (value?.type === 'identifier' && names.has(text(value))) names.add(text(id));
  });
  return names;
}

/** True when the `instanceof` expression's left operand is the value a lexically
 *  enclosing catch clause bound (its parameter or an alias of it), with no
 *  intervening function that rebinds the name as a parameter. */
function isCaughtValueSubject(binExpr: ASTNode, boundary: ASTNode, text: (n: ASTNode) => string): boolean {
  const subject = unwrapOperand(binExpr.children?.[0]);
  if (subject?.type !== 'identifier') return false;
  const name = text(subject);
  for (let cur = binExpr.parent; cur && cur !== boundary; cur = cur.parent) {
    if (FUNCTION_SCOPE_TYPES.has(cur.type) && declaresParam(cur, name, text)) return false;
    if (cur.type === 'catch_clause') {
      if (caughtNames(cur, text).has(name)) return true;
    }
  }
  return false;
}

/** TypeScript's syntax for extractFileSymbols: the reader picks it for every TS-family file. */
export const TS_FILE_SYMBOL_SYNTAX: FileSymbolSyntax = {
  raises,
  isNonPublicMethod,
  isInlineCallable: isAnonymousOrCallback,
  instanceofTargets: extractInstanceofTargets,
};
