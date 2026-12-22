/**
 * Spec 68 §9 — the `type-declarations` producer.
 *
 * Re-homes the former Go subprocess's struct/interface extraction (the
 * `Struct`/`Interface` `analyze` payloads) as a plain-data fact. It walks
 * the tree-sitter Go AST for `type_spec` nodes (the named declarations under a
 * `type (…)` block or a single `type X …`), and for each projects the two
 * metrics the size rules threshold on:
 *
 *   - a struct's `fieldCount` — the *expanded* field-name count, matching the
 *     Go binary's `len(structType.Fields.List)` expansion: `A, B, C int` is
 *     three `field_identifier`s (three fields), an embedded `Embedded` is one;
 *     `taggedFieldCount` is how many of those carry a struct tag;
 *   - an interface's `methodCount` — its direct `method_elem` children only,
 *     matching the Go binary's `len(method.Names) > 0 && FuncType` filter:
 *     an embedded `type_elem` (`io.Reader`) is not a method.
 *
 * Only named `type_spec` declarations are projected. An anonymous
 * `var x struct { … }` literal is a `struct_type` with no `type_spec` parent and
 * is absent here — the Go binary likewise iterates `*ast.TypeSpec` alone. The
 * tree dies with the file; `struct-size` and `interface-size` read only this
 * data (they never reach the AST, and never spawn the Go subprocess).
 *
 * `walkAST`/`getNodeText` are shared adapterBridge utilities that survive §15.
 */

import path from 'node:path';
import type { TypeDeclarationsFact } from '../../facts/shapes.js';
import type { AST, ASTNode } from '../types.js';
import { walkAST, getNodeText } from '../adapterBridge.js';

/** The expanded field count of a `struct_type` node (see the module header). */
function structFieldCounts(structType: ASTNode, source: string): { fieldCount: number; taggedFieldCount: number; untaggedFieldNames: string[] } {
  const list = (structType.children ?? []).find((c) => c.type === 'field_declaration_list');
  if (!list) return { fieldCount: 0, taggedFieldCount: 0, untaggedFieldNames: [] };
  let fieldCount = 0;
  let taggedFieldCount = 0;
  const untaggedFieldNames: string[] = [];
  for (const decl of list.children ?? []) {
    if (decl.type !== 'field_declaration') continue;
    const names = (decl.children ?? []).filter((c) => c.type === 'field_identifier');
    const n = names.length > 0 ? names.length : 1;
    fieldCount += n;
    if ((decl.children ?? []).some((c) => c.type === 'raw_string_literal' || c.type === 'interpreted_string_literal')) {
      taggedFieldCount += n;
    } else {
      for (const name of names) untaggedFieldNames.push(getNodeText(name, source));
    }
  }
  return { fieldCount, taggedFieldCount, untaggedFieldNames };
}

/** The method count of an `interface_type` node: direct `method_elem`s only. */
function interfaceMethodCount(interfaceType: ASTNode): number {
  return (interfaceType.children ?? []).filter((c) => c.type === 'method_elem').length;
}

/**
 * The receiver's type name of a method declaration (`func (s *Store) …` →
 * `Store`, `func (l List[T]) …` → `List`), or null.
 */
function receiverTypeName(method: ASTNode, source: string): string | null {
  const receiver = (method.children ?? []).find((c) => c.type === 'parameter_list');
  let found: string | null = null;
  walkAST(receiver ?? method, (n) => {
    if (found === null && receiver && n.type === 'type_identifier') found = getNodeText(n, source);
  });
  return found;
}

/**
 * Extract every named struct/interface declaration, and every method's
 * receiver type, from one parsed Go file.
 *
 * @param file - The parsed Go file whose type declarations are projected.
 * @returns One `TypeDeclarationsFact` per named struct/interface (size metrics).
 */
export function extractTypeDeclarations(file: { readonly file: string; readonly source: string; readonly ast: AST }): TypeDeclarationsFact[] {
  const out: TypeDeclarationsFact[] = [];
  walkAST(file.ast.root, (node) => {
    if (node.type === 'method_declaration') {
      const receiver = receiverTypeName(node, file.source);
      if (receiver) out.push({ kind: 'method', file: file.file, receiver, line: node.location.start.line, scope: path.dirname(file.file) });
      return;
    }
    if (node.type !== 'type_spec') return;
    const name = (node.children ?? []).find((c) => c.type === 'type_identifier');
    const type = (node.children ?? []).find(
      (c) => c.type === 'struct_type' || c.type === 'interface_type',
    );
    if (!name || !type) return;
    // The `type_spec` name sits at the declaration's start line, matching the
    // Go binary's `typeSpec.Pos().Line` (= `Name.Pos().Line`). `location` is
    // already 1-based (adapterBridge), no further compensation.
    const line = name.location.start.line;
    const text = getNodeText(name, file.source);
    if (type.type === 'struct_type') {
      out.push({ kind: 'struct', file: file.file, name: text, line, scope: path.dirname(file.file), ...structFieldCounts(type, file.source) });
    } else {
      out.push({ kind: 'interface', file: file.file, name: text, line, methodCount: interfaceMethodCount(type) });
    }
  });
  return out;
}
