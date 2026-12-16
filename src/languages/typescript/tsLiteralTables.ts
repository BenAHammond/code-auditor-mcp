/**
 * Tables of literals in TypeScript: the shapes that let a value read from a
 * module-level list of literal entries (`for (const t of TABLES) … t.name`)
 * count as one the code itself controls. The safety judgement itself stays
 * with the caller, passed in as `isSafe`.
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';

/** Methods that put new contents into an array, Set, Map or object. */
const CONTENT_MUTATORS = new Set(['push', 'unshift', 'splice', 'fill', 'copyWithin', 'set', 'add']);

/** Node types a field or element read passes through to reach its root. */
const ACCESS_TYPES = new Set(['member_expression', 'subscript_expression', 'parenthesized_expression', 'non_null_expression']);

/**
 * Is every value of an object literal safe? A computed key must be too, a
 * spread's argument must be, and a shorthand or method never is.
 *
 * @param raw - An `object` node.
 * @param isSafe - The caller's safety judgement.
 * @returns True when the literal holds only safe values.
 */
export function objectValuesSafe(raw: TreeSitterNode, isSafe: (n: TreeSitterNode) => boolean): boolean {
  return raw.namedChildren.every((member) => {
    if (!member || member.type === 'comment') return true;
    if (member.type === 'spread_element') return member.namedChild(0) !== null && isSafe(member.namedChild(0)!);
    if (member.type !== 'pair') return false;
    const key = member.childForFieldName('key');
    if (key?.type === 'computed_property_name' && !(key.namedChild(0) && isSafe(key.namedChild(0)!))) return false;
    const value = member.childForFieldName('value');
    return value !== null && isSafe(value);
  });
}

/**
 * The operand of a plain field read (`x.name`, `a.b.name`, `xs[0].name`),
 * whose safety makes the read safe; null for `this.x`, computed access, or
 * any other operand.
 *
 * @param raw - A `member_expression` node.
 * @returns The operand to judge, or null.
 */
export function fieldReadOperand(raw: TreeSitterNode): TreeSitterNode | null {
  const object = raw.childForFieldName('object');
  if (!object || !['identifier', 'member_expression', 'subscript_expression'].includes(object.type)) return null;
  return raw.childForFieldName('property')?.type === 'property_identifier' ? object : null;
}

/**
 * For `for (const t of xs)` binding `name`: the list iterated, and the values
 * the loop body writes through `t` (`t.name = v`), each of which must be safe
 * too. Null for `let`/`var`, `for … in`, a destructuring pattern, or a body
 * write whose value can't be read.
 *
 * @param loop - The `for_in_statement` that binds `name`.
 * @param name - The bound name.
 * @returns The list and the body's writes, or null.
 */
export function constOfLoopSource(loop: TreeSitterNode, name: string): { list: TreeSitterNode; writes: TreeSitterNode[] } | null {
  if (loop.childForFieldName('kind')?.text !== 'const' || loop.childForFieldName('operator')?.text !== 'of') return null;
  if (loop.childForFieldName('left')?.type !== 'identifier') return null;
  const list = loop.childForFieldName('right');
  const body = loop.childForFieldName('body');
  const writes = body ? contentWrites(body, name) : [];
  return list && writes ? { list, writes } : null;
}

/** The identifier a chain of field and element reads starts from. */
function accessRoot(n: TreeSitterNode | null): string | null {
  let cur = n;
  while (cur && ACCESS_TYPES.has(cur.type)) {
    cur = cur.type === 'parenthesized_expression' || cur.type === 'non_null_expression' ? cur.namedChild(0) : cur.childForFieldName('object');
  }
  return cur?.type === 'identifier' ? cur.text : null;
}

/**
 * The values `node` puts into `name`'s contents: a mutator call's arguments
 * (`name.push(x)`), the right side of an element or field write rooted at it
 * (`name[i] = x`, `name[i].f = x`), and `Object.assign(name, …)`'s sources.
 *
 * @param node - The subtree to search (a file, a loop body).
 * @param name - The list or object's name.
 * @returns The written values, or null when a write's value can't be read.
 */
export function contentWrites(node: TreeSitterNode, name: string): TreeSitterNode[] | null {
  const out: TreeSitterNode[] = [];
  let unreadable = false;
  const visit = (n: TreeSitterNode): void => {
    if (n.type === 'assignment_expression' || n.type === 'augmented_assignment_expression') {
      const left = n.childForFieldName('left');
      if (left && left.type !== 'identifier' && accessRoot(left) === name) {
        const right = n.childForFieldName('right');
        if (right) out.push(right);
        else unreadable = true;
      }
    } else if (n.type === 'call_expression') {
      const fn = n.childForFieldName('function');
      const args = n.childForFieldName('arguments')?.namedChildren.filter((a): a is TreeSitterNode => !!a && a.type !== 'comment') ?? [];
      if (fn?.type === 'member_expression') {
        const method = fn.childForFieldName('property')?.text ?? '';
        if (CONTENT_MUTATORS.has(method) && accessRoot(fn.childForFieldName('object')) === name) out.push(...args);
        if (method === 'assign' && fn.childForFieldName('object')?.text === 'Object' && accessRoot(args[0] ?? null) === name) out.push(...args.slice(1));
      }
    }
    for (const child of n.namedChildren) if (child) visit(child);
  };
  visit(node);
  return unreadable ? null : out;
}
