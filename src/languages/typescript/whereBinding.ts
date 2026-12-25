/**
 * Spec 69 R3 — local binding resolution for `.where(and(...conditions))`.
 *
 * A `.where(...)` whose predicate spreads a local array binding
 * (`and(...conditions)`) hides the tenant predicate from the query text: the
 * `data-access-calls` producer extracts the candidate node's own text, which
 * mentions `conditions` but not the `eq(orders.organizationId, …)` elements
 * assembled in prior statements. This module resolves that spread to the
 * elements — a local `const`/`let` array binding and its `.push(...)` calls —
 * within the enclosing function body only. Syntactic and repo-local, no type
 * checker, no cross-function analysis (Spec 69 R3's stated ceiling).
 *
 * The result distinguishes all-paths from some-paths: an element present in the
 * array initializer, or pushed unconditionally, scopes the query on every path;
 * an element pushed under an `if`/`switch`/ternary/`&&`/`||`/loop scopes it on
 * only some paths. `missing-org-filter` reads this to go quiet only on an
 * all-paths tenant predicate — a some-paths predicate still fires (the query
 * executes unscoped on the branch where the guard is absent).
 */

import { walkASTNodes } from '../astWalk.js';
import type { ASTNode, LanguageAdapter } from '../types.js';
import type { ResolvedPredicateElement, ResolvedWhere } from '../../facts/queries.js';
import { FUNCTION_NODE_TYPES } from './provenanceExtract.js';


/** Loop kinds whose body runs 0..N times — a push inside is some-paths. */
const LOOP_TYPES = new Set([
  'for_statement',
  'for_in_statement',
  'while_statement',
  'do_statement',
]);

function textOf(node: ASTNode, sourceCode: string, adapter: LanguageAdapter): string {
  return adapter.getNodeText(node, sourceCode);
}

/** Direct children of a given node type (name/property/condition discovery). */
function childrenOfType(node: ASTNode, type: string): ASTNode[] {
  return (node.children ?? []).filter((c) => c.type === type);
}

/** Array/argument expression children — filter out the `,` separator (the only
 *  significant anonymous node inside an array literal or an argument list). */
function expressionChildren(node: ASTNode): ASTNode[] {
  return (node.children ?? []).filter((c) => c.type !== ',');
}

/** Depth-first traversal that never descends into a nested function body — the
 *  binding resolution is within-function only (Spec 69 R3's ceiling). */
function collectWithin(node: ASTNode, predicate: (n: ASTNode) => boolean): ASTNode[] {
  const out: ASTNode[] = [];
  const visit = (__n: ASTNode, __isRoot: boolean): void => {
    // Iterative: a deep tree must not overflow the stack. Each node's queued
    // children are visited after it, in the order the body queued them.
    const __stack: [ASTNode, boolean][] = [[__n, __isRoot]];
    while (__stack.length > 0) {
      const [n, isRoot] = __stack.pop() as [ASTNode, boolean];
      const __next: [ASTNode, boolean][] = [];
      const __queue = (q0: ASTNode, q1: boolean): void => { __next.push([q0, q1]); };
      ((): void => {
        if (!isRoot && FUNCTION_NODE_TYPES.has(n.type)) return;
        if (predicate(n)) out.push(n);
        for (const c of n.children ?? []) __queue(c, false);
      })();
      for (let i = __next.length - 1; i >= 0; i--) __stack.push(__next[i]);
    }
  };
  visit(node, true);
  return out;
}

/** Plain full-subtree walk (used to find the spread inside the candidate call). */
function walk(node: ASTNode, fn: (n: ASTNode) => void): void {
  walkASTNodes(node, (n) => {
    fn(n);
  });
}

/** True when `node` is a `<binding>.push(...)` call. */
function isPushCall(
  node: ASTNode,
  bindingName: string,
  sourceCode: string,
  adapter: LanguageAdapter,
): boolean {
  if (node.type !== 'call_expression') return false;
  const member = (node.children ?? []).find((c) => c.type === 'member_expression');
  if (!member) return false;
  const object = (member.children ?? []).find((c) => c.type === 'identifier');
  const property = (member.children ?? []).find((c) => c.type === 'property_identifier');
  if (!object || !property) return false;
  return (
    textOf(object, sourceCode, adapter) === bindingName &&
    textOf(property, sourceCode, adapter) === 'push'
  );
}

/** First argument of a call (the pushed element), skipping the `,` separator. */
function firstArgument(
  callNode: ASTNode,
  sourceCode: string,
  adapter: LanguageAdapter,
): ASTNode | null {
  const args = (callNode.children ?? []).find((c) => c.type === 'arguments');
  if (!args) return null;
  return expressionChildren(args)[0] ?? null;
}

/** The `if (...)` condition text with the outer parens stripped. */
function conditionLabel(
  ifNode: ASTNode,
  sourceCode: string,
  adapter: LanguageAdapter,
): string {
  const cond = (ifNode.children ?? []).find((c) => c.type === 'parenthesized_expression');
  if (cond) {
    const t = textOf(cond, sourceCode, adapter).trim();
    return t.replace(/^\((.*)\)$/s, '$1').trim();
  }
  return 'if';
}

/** Best-effort condition label for a switch-case / ternary gating node. */
function branchLabel(
  node: ASTNode,
  sourceCode: string,
  adapter: LanguageAdapter,
): string {
  if (node.type === 'if_statement') return conditionLabel(node, sourceCode, adapter);
  if (node.type === 'switch_case' || node.type === 'ternary_expression') {
    const first = (node.children ?? []).find(
      (c) => c.type !== ':' && c.type !== '?' && c.type !== '{' && c.type !== '}',
    );
    if (first) return textOf(first, sourceCode, adapter).trim();
  }
  return node.type;
}

/**
 * Classify a `.push(...)` call as all-paths or some-paths by walking up from it
 * to the enclosing function. A push gated by an `if`/`switch`/ternary/`&&`/
 * `||`/loop is some-paths, with the guard's text as the branch name.
 */
function gateInfo(
  pushNode: ASTNode,
  fnNode: ASTNode,
  sourceCode: string,
  adapter: LanguageAdapter,
): { gated: boolean; branch?: string } {
  let child = pushNode;
  let cur: ASTNode | null = pushNode.parent ?? null;
  while (cur && cur !== fnNode) {
    const t = cur.type;
    if (t === 'if_statement' || t === 'switch_case' || t === 'ternary_expression') {
      return { gated: true, branch: branchLabel(cur, sourceCode, adapter) };
    }
    if (LOOP_TYPES.has(t)) {
      return { gated: true, branch: t };
    }
    if (t === 'binary_expression') {
      const kids = cur.children ?? [];
      const opIdx = kids.findIndex((c) => c.type === '&&' || c.type === '||');
      // A push on the right of `&&`/`||` runs only when the guard short-circuits
      // it there; a push on the left always runs.
      if (opIdx >= 0 && kids.indexOf(child) > opIdx) {
        const left = kids
          .slice(0, opIdx)
          .map((c) => textOf(c, sourceCode, adapter).trim())
          .join(' ');
        return { gated: true, branch: left || kids[opIdx].type };
      }
    }
    child = cur;
    cur = cur.parent ?? null;
  }
  return { gated: false };
}

/** The identifier a spread inside `node` spreads (`...conditions`), or null. */
function spreadIdentifier(node: ASTNode, sourceCode: string, adapter: LanguageAdapter): string | null {
  let name: string | null = null;
  walk(node, (n) => {
    if (name !== null || n.type !== 'spread_element') return;
    const id = childrenOfType(n, 'identifier')[0];
    if (id && /^[A-Za-z_$][\w$]*$/.test(textOf(id, sourceCode, adapter))) name = textOf(id, sourceCode, adapter);
  });
  return name;
}

/** The identifier a `.where(name)` call inside `node` takes as its whole predicate, or null. */
function wherePredicateIdentifier(node: ASTNode, sourceCode: string, adapter: LanguageAdapter): string | null {
  let name: string | null = null;
  walk(node, (n) => {
    if (name !== null || n.type !== 'call_expression') return;
    const member = (n.children ?? []).find((c) => c.type === 'member_expression');
    const property = member && (member.children ?? []).find((c) => c.type === 'property_identifier');
    if (!property || textOf(property, sourceCode, adapter) !== 'where') return;
    const arg = firstArgument(n, sourceCode, adapter);
    if (arg?.type === 'identifier') name = textOf(arg, sourceCode, adapter);
  });
  return name;
}

/** The last declarator of `name` in `fn` that ends before `anchor` starts (declared before use). */
function declaratorBefore(fn: ASTNode, name: string, anchor: ASTNode, sourceCode: string, adapter: LanguageAdapter): ASTNode | null {
  const declarators = collectWithin(fn, (n) => n.type === 'variable_declarator')
    .filter((d) => d.range[1] <= anchor.range[0])
    .filter((d) => {
      const id = childrenOfType(d, 'identifier')[0];
      return id && textOf(id, sourceCode, adapter) === name;
    });
  return declarators[declarators.length - 1] ?? null;
}

/**
 * The elements of the local array binding `name` that exist when `anchor`
 * runs: its initializer's elements (all paths) and the elements pushed before
 * it (all paths unless the push is gated).
 */
function arrayBindingElements(fn: ASTNode, name: string, anchor: ASTNode, sourceCode: string, adapter: LanguageAdapter): ResolvedPredicateElement[] {
  const elements: ResolvedPredicateElement[] = [];
  const declarator = declaratorBefore(fn, name, anchor, sourceCode, adapter);
  const value = declarator && (declarator.children ?? []).find((c) => c.type === 'array');
  if (value) {
    for (const el of expressionChildren(value)) elements.push({ text: textOf(el, sourceCode, adapter).trim(), allPaths: true });
  }
  for (const push of collectWithin(fn, (n) => isPushCall(n, name, sourceCode, adapter))) {
    if (push.range[1] > anchor.range[0]) continue; // pushed after the query ran
    const arg = firstArgument(push, sourceCode, adapter);
    if (!arg) continue;
    const gate = gateInfo(push, fn, sourceCode, adapter);
    elements.push({ text: textOf(arg, sourceCode, adapter).trim(), allPaths: !gate.gated, branch: gate.gated ? gate.branch : undefined });
  }
  return elements;
}

/**
 * Resolve a `.where(...)` predicate the query text does not spell out to the
 * elements it is built from, classified all-paths vs some-paths:
 *   - a spread (`.where(and(...conditions))`) → the local `conditions` array;
 *   - a `const` predicate (`const whereClause = eq(t.workspaceId, id)` then
 *     `.where(whereClause)`) → its initializer, and through a spread inside it
 *     (`const whereClause = and(...conditions)`) → the array's elements.
 * A `let` predicate can be reassigned on some path, so it is not resolved.
 *
 * @param callNode The data-access candidate node (the whole query statement).
 * @param sourceCode The file source for text extraction.
 * @param adapter The language adapter (text/type/parent navigation).
 * @returns The resolved elements, or null when nothing resolves (the caller then fires as today).
 */
export function resolveWhereBinding(
  callNode: ASTNode,
  sourceCode: string,
  adapter: LanguageAdapter,
): ResolvedWhere | null {
  // The enclosing function — the resolution ceiling.
  let fn: ASTNode | null = callNode.parent ?? null;
  while (fn && !FUNCTION_NODE_TYPES.has(fn.type)) fn = fn.parent ?? null;
  if (!fn) return null;

  const spread = spreadIdentifier(callNode, sourceCode, adapter);
  if (spread !== null) {
    const elements = arrayBindingElements(fn, spread, callNode, sourceCode, adapter);
    return elements.length > 0 ? { elements } : null;
  }

  const predicate = wherePredicateIdentifier(callNode, sourceCode, adapter);
  if (predicate === null) return null;
  const declarator = declaratorBefore(fn, predicate, callNode, sourceCode, adapter);
  if (!declarator || !/^const\b/.test(textOf(declarator.parent ?? declarator, sourceCode, adapter))) return null;
  const init = (declarator.children ?? []).filter((c) => c.type !== 'identifier' && c.type !== 'type_annotation' && c.type !== '=').pop();
  if (!init) return null;
  const inner = spreadIdentifier(init, sourceCode, adapter);
  if (inner !== null) {
    const elements = arrayBindingElements(fn, inner, init, sourceCode, adapter);
    return elements.length > 0 ? { elements } : null;
  }
  return { elements: [{ text: textOf(init, sourceCode, adapter).trim(), allPaths: true }] };
}

/** Builder methods whose first argument is a table the query reads or changes. */
const TABLE_ARGUMENT_METHODS = new Set(['from', 'innerJoin', 'leftJoin', 'rightJoin', 'fullJoin', 'crossJoin', 'update', 'delete']);

/** The relational query API's read methods (`db.query.<table>.findFirst(…)`). */
const RELATIONAL_METHODS = new Set(['findFirst', 'findMany']);

/** The `<table>` of a `….query.<table>.<method>(…)` call, or null. */
function relationalQueryTable(call: ASTNode, sourceCode: string, adapter: LanguageAdapter): string | null {
  const callee = (call.children ?? []).find((c) => c.type === 'member_expression');
  const tableMember = callee?.children?.[0];
  if (tableMember?.type !== 'member_expression') return null;
  const namespace = tableMember.children?.[0];
  const namespaceName = namespace?.type === 'member_expression'
    ? (namespace.children ?? []).find((c) => c.type === 'property_identifier')
    : undefined;
  if (!namespaceName || textOf(namespaceName, sourceCode, adapter) !== 'query') return null;
  const table = (tableMember.children ?? []).find((c) => c.type === 'property_identifier');
  return table ? textOf(table, sourceCode, adapter) : null;
}

/** The value of an object literal's `where` property, or null. */
function whereProperty(object: ASTNode, sourceCode: string, adapter: LanguageAdapter): ASTNode | null {
  for (const pair of object.children ?? []) {
    if (pair.type !== 'pair') continue;
    const key = pair.children?.[0];
    if (!key || textOf(key, sourceCode, adapter) !== 'where') continue;
    const value = (pair.children ?? []).filter((c) => c.type !== ':' && c !== key)[0];
    return value ?? null;
  }
  return null;
}

/** The property name of a call's `x.method(…)` callee, or null. */
function calledMethod(call: ASTNode, sourceCode: string, adapter: LanguageAdapter): string | null {
  const member = (call.children ?? []).find((c) => c.type === 'member_expression');
  const property = member && (member.children ?? []).find((c) => c.type === 'property_identifier');
  return property ? textOf(property, sourceCode, adapter) : null;
}

/**
 * The columns a Drizzle `.where(sql\`…\`)` predicate names: the property of each
 * `${table.column}` interpolation whose `table` is one the query reads (a
 * `.from`/join/`update`/`delete` argument in the same chain), in order, without
 * repeats. Any other interpolation (`${route.prefix}`) is a value. A raw
 * template is opaque to the SQL parser, so this is the only reading of which
 * columns it filters by.
 *
 * @param callNode - The data-access call.
 * @param sourceCode - The file's text.
 * @param adapter - The file's adapter.
 * @returns The columns; null when the call has no `.where` whose argument is a
 *   `sql` template, or names no table the template's columns could belong to.
 */
export function whereTemplateColumns(callNode: ASTNode, sourceCode: string, adapter: LanguageAdapter): string[] | null {
  let template: ASTNode | null = null;
  const tables = new Set<string>();
  walk(callNode, (n) => {
    if (n.type !== 'call_expression') return;
    const method = calledMethod(n, sourceCode, adapter);
    const arg = firstArgument(n, sourceCode, adapter);
    if (method !== null && TABLE_ARGUMENT_METHODS.has(method) && arg?.type === 'identifier') {
      tables.add(textOf(arg, sourceCode, adapter));
    }
    // The relational form, `db.query.<table>.findFirst({ where: sql`…` })`: the
    // table is the member after `query`, the predicate the `where` property.
    const relationalTable = method !== null && RELATIONAL_METHODS.has(method) ? relationalQueryTable(n, sourceCode, adapter) : null;
    if (relationalTable !== null) tables.add(relationalTable);
    const predicate = method === 'where' ? arg : relationalTable !== null && arg?.type === 'object' ? whereProperty(arg, sourceCode, adapter) : null;
    if (template !== null || predicate?.type !== 'call_expression') return;
    const tag = predicate.children?.[0];
    if (tag?.type !== 'identifier' || textOf(tag, sourceCode, adapter) !== 'sql') return;
    template = (predicate.children ?? []).find((c) => c.type === 'template_string') ?? null;
  });
  if (template === null || tables.size === 0) return null;
  const columns: string[] = [];
  walk(template, (n) => {
    if (n.type !== 'template_substitution') return;
    const member = (n.children ?? []).find((c) => c.type === 'member_expression');
    const object = member?.children?.[0];
    const property = member && (member.children ?? []).find((c) => c.type === 'property_identifier');
    if (object?.type !== 'identifier' || !property || !tables.has(textOf(object, sourceCode, adapter))) return;
    const name = textOf(property, sourceCode, adapter);
    if (!columns.includes(name)) columns.push(name);
  });
  return columns;
}
