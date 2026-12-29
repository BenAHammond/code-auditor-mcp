/**
 * The TypeScript `declaration-docs` reader: each top-level interface, type
 * alias and enum, with the doc comment above it (above its `export`, when
 * exported). TypeScript classes are judged from `file-symbols`; these are the
 * type declarations nothing else reads, so an exported interface was never
 * doc-checked while a Go type was.
 */
import type { ReaderFile } from '../readerFile.js';
import type { DeclarationDocFact } from '../../facts/documentation.js';
import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';

/** The type declarations read, by node type, with the noun a message names them by. */
const TYPE_NOUNS: Readonly<Record<string, string>> = {
  interface_declaration: 'interface',
  type_alias_declaration: 'type',
  enum_declaration: 'enum',
};

/** Each top-level type declaration, and whether an `export` declares it. */
function topLevelTypes(file: ReaderFile): Array<{ node: ASTNode; exported: boolean }> {
  const out: Array<{ node: ASTNode; exported: boolean }> = [];
  for (const statement of file.ast.root.children ?? []) {
    const type = file.adapter.getNodeType(statement);
    if (type in TYPE_NOUNS) out.push({ node: statement, exported: false });
    else if (type === 'export_statement') {
      const declaration = (statement.children ?? []).find((c) => file.adapter.getNodeType(c) in TYPE_NOUNS);
      if (declaration) out.push({ node: declaration, exported: true });
    }
  }
  return out;
}

/**
 * The file's type declarations as declaration docs.
 * @param file - The parsed file.
 * @returns One fact per top-level interface, type alias and enum.
 */
export function readTsTypeDeclarationDocs(file: ReaderFile): DeclarationDocFact[] {
  return topLevelTypes(file).flatMap(({ node, exported }) => {
    const raw = getRawNode(node);
    const name = raw.childForFieldName('name');
    if (!name) return [];
    return [{
      file: file.file,
      kind: 'type' as const,
      noun: TYPE_NOUNS[raw.type],
      name: name.text,
      line: name.startPosition.row + 1,
      column: name.startPosition.column + 1,
      exported,
      doc: file.adapter.getDocumentation(node),
      declLine: raw.startPosition.row + 1,
      groupDoc: false,
    }];
  });
}

/**
 * declaration-docs (TS/JS) — the top-level interface, type alias and enum declarations.
 * @param file - The parsed file.
 * @returns How many there are.
 */
export function countTsTypeDeclarations(file: ReaderFile): number {
  return topLevelTypes(file).length;
}
