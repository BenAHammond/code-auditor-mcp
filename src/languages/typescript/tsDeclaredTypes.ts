/**
 * TypeScript's declared types as the receiver-root resolver reads them:
 * interface / object-type-alias field types (`Env → { DB: 'D1Database' }`) and
 * the `extends` clause of the class a node sits in. receiverRoot.ts dispatches
 * here per language.
 */
import type { AST, LanguageAdapter, ASTNode } from '../types.js';

/**
 * Extract interface and type-alias field-type maps (`Env → { DB: 'D1Database' }`)
 * for the member-chain resolution arm (Spec 70 decision B3). Walks
 * `interface_declaration` bodies (`interface_body`) and `type_alias_declaration`
 * object-literal bodies (`object_type`) for `property_signature` nodes, mapping
 * each declared field name to its type text. A name with a body but no typed
 * fields still yields a (possibly empty) entry — the entry's presence tells
 * {@link classifyMemberPath} the name is a *known* interface, so an unknown
 * field cannot-fire rather than falls back to the bare type name.
 *
 * @param ast the parsed file AST to walk for interface/type-alias declarations
 * @param adapter the language adapter used to find and read declaration nodes
 * @param sourceCode the file source text for reading node text
 * @param keep which declarations to read; all of them when omitted
 * @returns a name → field-name → type-text map for every interface/type alias kept
 */
export function tsInterfaceFields(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  keep: (decl: ASTNode) => boolean = () => true,
): Map<string, Map<string, string>> {
  const fields = new Map<string, Map<string, string>>();
  const decls = adapter.findNodes(ast, {
    type: ['interface_declaration', 'type_alias_declaration'],
    custom: (n: ASTNode) =>
      n.type === 'interface_declaration' ||
      (n.type === 'type_alias_declaration' &&
        adapter.getChildren(n).some((c) => c.type === 'object_type')),
  });

  for (const decl of decls) {
    if (!keep(decl)) continue;
    const nameNode = adapter.getChildren(decl).find((c) => c.type === 'type_identifier');
    const name = nameNode ? adapter.getNodeText(nameNode, sourceCode) : null;
    if (!name) continue;
    const body = adapter
      .getChildren(decl)
      .find((c) => c.type === 'interface_body' || c.type === 'object_type');
    if (!body) continue;

    let fieldMap = fields.get(name);
    if (!fieldMap) {
      fieldMap = new Map<string, string>();
      fields.set(name, fieldMap);
    }

    for (const sig of adapter.getChildren(body)) {
      if (sig.type !== 'property_signature') continue;
      const fieldNameNode = adapter.getChildren(sig).find((c) => c.type === 'property_identifier');
      const fieldName = fieldNameNode ? adapter.getNodeText(fieldNameNode, sourceCode) : null;
      if (!fieldName) continue;
      const typeText = propertySignatureFieldType(sig, adapter, sourceCode);
      if (typeText === undefined) continue;
      if (!fieldMap.has(fieldName)) fieldMap.set(fieldName, typeText);
    }
  }

  return fields;
}

/** Read a `property_signature`'s type text, stripping the annotation's `:`. */
function propertySignatureFieldType(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): string | undefined {
  const typeAnn = adapter.getChildren(node).find((c) => c.type === 'type_annotation');
  if (!typeAnn) return undefined;
  const typeNode = adapter.getChildren(typeAnn).find((c) => c.type !== ':');
  if (typeNode) {
    const text = adapter.getNodeText(typeNode, sourceCode);
    if (text) return text.trim();
  }
  const raw = adapter.getNodeText(typeAnn, sourceCode);
  return raw ? raw.trim().replace(/^:\s*/, '') : undefined;
}

/**
 * The enclosing class declaration's `extends` clause text
 * (`WorkflowEntrypoint<Env>`), or null when the node is not inside a class or
 * the class has no base class. The smallest enclosing class wins (nested classes
 * resolve to the innermost), matching the deleted form-3 producer.
 *
 * @param ast the parsed file AST searched for enclosing classes
 * @param adapter the language adapter used to find and read class nodes
 * @param node the node whose enclosing class heritage is sought
 * @param sourceCode the file source text for reading the heritage text
 * @returns the enclosing class's `extends` clause text, or null when none applies
 */
export function tsEnclosingClassHeritage(
  ast: AST,
  adapter: LanguageAdapter,
  node: ASTNode,
  sourceCode: string,
): string | null {
  const line = node.location.start.line;
  const classes = adapter.findNodes(ast, {
    type: ['class_declaration', 'abstract_class_declaration'],
  });
  let best: ASTNode | null = null;
  let bestSpan = Number.POSITIVE_INFINITY;
  for (const cls of classes) {
    const start = cls.location.start.line;
    const end = cls.location.end.line;
    if (start <= line && line <= end) {
      const span = end - start;
      if (span < bestSpan) {
        bestSpan = span;
        best = cls;
      }
    }
  }
  if (!best) return null;
  const heritage = adapter.getChildren(best).find((c) => c.type === 'class_heritage');
  if (!heritage) return null;
  const ext = adapter.getChildren(heritage).find((c) => c.type === 'extends_clause');
  if (!ext) return null;
  return adapter.getNodeText(ext, sourceCode).trim().replace(/^extends\s+/, '');
}
