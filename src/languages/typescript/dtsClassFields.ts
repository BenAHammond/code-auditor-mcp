/**
 * A TypeScript declaration file's class shape: the type parameters and
 * instance field types one base class declares in a `.d.ts`, for receiver
 * resolution through `extends` (Spec 70 Q3, Item 1).
 */

import { readFileSync } from 'node:fs';
import { parseFile, getNodeText } from '../adapterBridge.js';
import type { ASTNode } from '../types.js';

/** The declared shape of one heritage base class, read from its `.d.ts`:
 *  its type-parameter names/defaults and its instance field → declared type map.
 *  No bundled name list — the declaration is the source of truth. */
export interface HeritageClassDecl {
  typeParams: readonly HeritageTypeParam[];
  fields: ReadonlyMap<string, string>;
}

/** One type parameter: its name and its declared default (`unknown` for
 *  `Env = unknown`), or null when no default is declared. */
export interface HeritageTypeParam {
  name: string;
  default: string | null;
}

/** Strip a tree-sitter `default_type` (`= unknown`) / `type_annotation`
 *  (`: Env`) wrapper to the bare type text. */
function stripTypePrefix(text: string): string {
  const t = text.trim();
  return t.replace(/^[=:]/, '').trim();
}

/** The enclosing class declaration named `base`, or null when the `.d.ts`
 *  declares no such class. Both `class_declaration` and
 *  `abstract_class_declaration` name their class via a leading `type_identifier`
 *  child (tree-sitter renders a class name as a type identifier, not an
 *  identifier). */
function findClassNamed(root: ASTNode, base: string, sourceCode: string): ASTNode | null {
  const stack: ASTNode[] = [root];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (node.type === 'class_declaration' || node.type === 'abstract_class_declaration') {
      const nameNode = node.children?.find((c) => c.type === 'type_identifier');
      if (nameNode && getNodeText(nameNode, sourceCode) === base) return node;
    }
    if (node.children) for (const c of node.children) stack.push(c);
  }
  return null;
}

/** Read one heritage base class's declared type parameters and instance fields
 *  from a `.d.ts`. Returns null (abstain) when the file is unreadable, unparseable,
 *  or declares no class named `base`. Only `public_field_definition` members are
 *  read — `method_signature`/`constructor` members carry no field type and are
 *  skipped, so a base class that declares only methods yields no fields.
 *
 * @param dtsPath - The declaration file to read.
 * @param base - The class name to find in it.
 * @returns The class's type parameters and field types, or null when the file
 *   is missing, does not parse, or declares no such class. Any other read
 *   failure (a permission error) is thrown.
 */
export function readClassFieldTypes(dtsPath: string, base: string): HeritageClassDecl | null {
  let content: string;
  try {
    content = readFileSync(dtsPath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
  const ast = parseFile(dtsPath, content);
  if (!ast) return null;
  const classNode = findClassNamed(ast.root, base, content);
  if (!classNode) return null;

  const typeParams: HeritageTypeParam[] = [];
  const fields = new Map<string, string>();
  for (const child of classNode.children ?? []) {
    if (child.type === 'type_parameters') {
      for (const tp of child.children ?? []) {
        if (tp.type !== 'type_parameter') continue;
        let name: string | null = null;
        let def: string | null = null;
        for (const c of tp.children ?? []) {
          if (c.type === 'type_identifier' && name === null) name = getNodeText(c, content);
          else if (c.type === 'default_type') def = stripTypePrefix(getNodeText(c, content));
        }
        if (name !== null) typeParams.push({ name, default: def });
      }
    } else if (child.type === 'class_body') {
      for (const member of child.children ?? []) {
        if (member.type !== 'public_field_definition') continue;
        let fieldName: string | null = null;
        let fieldType: string | null = null;
        for (const c of member.children ?? []) {
          if (c.type === 'property_identifier') fieldName = getNodeText(c, content);
          else if (c.type === 'type_annotation') fieldType = stripTypePrefix(getNodeText(c, content));
        }
        if (fieldName !== null && fieldType !== null) fields.set(fieldName, fieldType);
      }
    }
  }
  return { typeParams, fields };
}
