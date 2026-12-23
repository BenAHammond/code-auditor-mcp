/**
 * Which of the loops around a TypeScript/JavaScript node run it again for each
 * item: `for`/`while`/`do` statements, and iterator callbacks (`ids.map(id =>
 * …)`, `.forEach`, `.filter`, …) when the node is inside the callback rather
 * than the subject the method is called on (`db.all().map(r => …)` runs the
 * query once).
 *
 * A callback handed to a concurrency limiter is a bounded, concurrent per-item
 * fetch, the deliberate form of one query per item, so the loops outside it do
 * not count: `const limit = pLimit(4); ids.map((id) => limit(() => db.query(…)))`.
 * The limiter is a function a `p-limit` import returned.
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';
import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { isFunctionType } from '../tree-sitter/converter.js';

const LOOPS = new Set(['for_statement', 'for_in_statement', 'while_statement', 'do_statement']);

const ITERATOR_METHODS = new Set(['forEach', 'map', 'filter', 'reduce', 'some', 'every', 'find', 'findIndex', 'flatMap']);

/** Packages whose default (or `pLimit`) export makes a concurrency-limited runner. */
const LIMITER_PACKAGES = new Set(['p-limit']);

/** Is `call` an iterator method call whose callback list is `child`? */
function iteratesOver(call: TreeSitterNode, child: TreeSitterNode): boolean {
  if (call.type !== 'call_expression' || child.type !== 'arguments') return false;
  const callee = call.childForFieldName('function');
  if (callee?.type !== 'member_expression') return false;
  return ITERATOR_METHODS.has(callee.childForFieldName('property')?.text ?? '');
}

/** The local names a file binds to a limiter package's export. */
function limiterFactories(root: TreeSitterNode): Set<string> {
  const names = new Set<string>();
  for (const stmt of root.namedChildren) {
    if (stmt?.type !== 'import_statement') continue;
    const source = stmt.childForFieldName('source')?.text.slice(1, -1) ?? '';
    if (!LIMITER_PACKAGES.has(source)) continue;
    const clause = stmt.namedChildren.find((c) => c?.type === 'import_clause');
    for (const part of clause?.namedChildren ?? []) {
      if (part?.type === 'identifier') names.add(part.text);
      if (part?.type === 'named_imports') {
        for (const spec of part.namedChildren) {
          if (spec?.type !== 'import_specifier') continue;
          const local = spec.childForFieldName('alias') ?? spec.childForFieldName('name');
          if (local) names.add(local.text);
        }
      }
    }
  }
  return names;
}

/** The names declared as the result of calling a limiter factory (`const limit = pLimit(4)`). */
function limiters(root: TreeSitterNode): Set<string> {
  const factories = limiterFactories(root);
  const names = new Set<string>();
  if (factories.size === 0) return names;
  const stack: TreeSitterNode[] = [root];
  for (let n = stack.pop(); n; n = stack.pop()) {
    if (n.type === 'variable_declarator') {
      const value = n.childForFieldName('value');
      const name = n.childForFieldName('name');
      if (name?.type === 'identifier' && value?.type === 'call_expression'
        && factories.has(value.childForFieldName('function')?.text ?? '')) names.add(name.text);
    }
    for (const c of n.namedChildren) if (c) stack.push(c);
  }
  return names;
}

/** Is a function passed straight to a call of a limiter (`limit(() => …)`)? */
function runsUnderLimit(fn: TreeSitterNode, limiterNames: () => Set<string>): boolean {
  const args = fn.parent;
  const call = args?.parent;
  if (args?.type !== 'arguments' || call?.type !== 'call_expression') return false;
  const callee = call.childForFieldName('function');
  return callee?.type === 'identifier' && limiterNames().has(callee.text);
}

/**
 * The loops that run a node again for each item.
 *
 * @param node - A node of a TypeScript or JavaScript file, usually a call.
 * @returns The loops, innermost first; empty when none repeats it.
 */
export function tsRepeatingLoops(node: ASTNode): ASTNode[] {
  const loops: ASTNode[] = [];
  let names: Set<string> | null = null;
  const limiterNames = (): Set<string> => {
    names ??= limiters(getRawNode(node).tree.rootNode);
    return names;
  };
  for (let child = node, at = node.parent; at; child = at, at = at.parent) {
    const raw = getRawNode(at);
    if (isFunctionType(raw.type) && runsUnderLimit(raw, limiterNames)) return loops;
    if (LOOPS.has(raw.type) || iteratesOver(raw, getRawNode(child))) loops.push(at);
  }
  return loops;
}
