/**
 * Is a TypeScript field, read as `this.X`, safe to splice into SQL because of
 * how it is written? The field analogue of a checked parameter: whatever it
 * holds was checked, or was a safe value, on the way in.
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';

/** The two judgments the field check borrows from the safety analysis. */
export interface FieldWriteJudge {
  /** Is a written value safe where it is written? */
  isSafe(value: TreeSitterNode): boolean;
  /** Does a statement leave unless `name` matches an identifier-only pattern? */
  checks(statement: TreeSitterNode, name: string): boolean;
}

/**
 * True when `this.X` names a field no code outside its class can write
 * (`private`, `readonly` or `#X`), and every write of it is safe: its
 * initializer, `this.X = v` anywhere in the class, and, for a constructor
 * parameter property, the argument checked by a guard at the top of the
 * constructor (`if (!/^[a-z_]+$/.test(x)) throw …`).
 *
 * @param member The `this.X` member expression.
 * @param judge The safety analysis's value and guard judgments.
 * @returns True only when the field is shielded and has at least one write, all safe.
 */
export function isFieldOnlyWrittenSafe(member: TreeSitterNode, judge: FieldWriteJudge): boolean {
  const object = member.childForFieldName('object');
  const prop = member.childForFieldName('property');
  if (object?.type !== 'this' || !prop) return false;
  const body = enclosingClassBody(member);
  if (!body) return false;
  const declared = declaredWrites(body, prop.text, judge);
  if (declared === null) return false;
  const assigned = assignedWrites(body, prop.text, judge);
  if (assigned === null) return false;
  const shielded = prop.type === 'private_property_identifier' || declared.shielded;
  return shielded && declared.writes + assigned > 0;
}

/** The body of the class a node sits in. */
function enclosingClassBody(node: TreeSitterNode): TreeSitterNode | null {
  for (let n = node.parent; n; n = n.parent) {
    if (n.type === 'class_declaration' || n.type === 'abstract_class_declaration' || n.type === 'class') {
      return n.childForFieldName('body');
    }
  }
  return null;
}

/** The field's declaration writes: its initializer and a constructor
 *  parameter property. Null when one of them is not safe. */
function declaredWrites(body: TreeSitterNode, name: string, judge: FieldWriteJudge): { shielded: boolean; writes: number } | null {
  let shielded = false;
  let writes = 0;
  for (const item of body.namedChildren) {
    if (!item) continue;
    if (item.type === 'public_field_definition' && item.childForFieldName('name')?.text === name) {
      shielded ||= hasWriteShield(item);
      const value = item.childForFieldName('value');
      if (value) {
        writes++;
        if (!judge.isSafe(value)) return null;
      }
    }
    if (item.type === 'method_definition' && item.childForFieldName('name')?.text === 'constructor') {
      for (const param of item.childForFieldName('parameters')?.namedChildren ?? []) {
        if (!param || param.childForFieldName('pattern')?.text !== name || !hasWriteShield(param)) continue;
        shielded = true;
        writes++;
        const statements = item.childForFieldName('body')?.namedChildren ?? [];
        if (!statements.some((stmt) => stmt !== null && judge.checks(stmt, name))) return null;
      }
    }
  }
  return { shielded, writes };
}

/** How many `this.X = v` writes the class makes; null when one is not safe
 *  (a compound `+=` never is). */
function assignedWrites(body: TreeSitterNode, name: string, judge: FieldWriteJudge): number | null {
  let writes = 0;
  let unsafe = false;
  const visit = (n: TreeSitterNode): void => {
    if (unsafe) return;
    if (n.type === 'assignment_expression' || n.type === 'augmented_assignment_expression') {
      const left = n.childForFieldName('left');
      if (left?.type === 'member_expression' && left.childForFieldName('object')?.type === 'this'
        && left.childForFieldName('property')?.text === name) {
        writes++;
        const right = n.childForFieldName('right');
        if (n.type !== 'assignment_expression' || !right || !judge.isSafe(right)) unsafe = true;
      }
    }
    for (const c of n.namedChildren) if (c) visit(c);
  };
  visit(body);
  return unsafe ? null : writes;
}

/** Does a field or parameter-property declaration keep code outside its
 *  class from writing it (`private`, `readonly`)? A constructor parameter
 *  without either is no property at all. */
function hasWriteShield(decl: TreeSitterNode): boolean {
  const modifiers = decl.children.filter((c): c is TreeSitterNode => c !== null)
    .map((c) => (c.type === 'accessibility_modifier' ? c.text : c.type));
  return modifiers.includes('private') || modifiers.includes('readonly');
}
