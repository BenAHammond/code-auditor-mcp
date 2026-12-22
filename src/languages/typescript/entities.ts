/**
 * The TypeScript/JavaScript `cross-language-entities` reader: functions,
 * methods, classes and interfaces, with their callees, references and
 * namespace bindings.
 */

import type { AST, ASTNode } from '../types.js';
import type { CrossLanguageEntity, ParameterInfo } from '../../facts/crossLanguage.js';
import { walkAST, getNodeText, getFieldNode, calculateComplexity, isExported } from '../adapterBridge.js';
import { tsDeclaredUnused } from './unusedSuppression.js';
import { clSignatureText, clBodyText, clNodeName, clEntityId, clCollectCallees, clIsNestedFunction, clCollectFileReferences, clCollectNamespaceBindings, clMakeFunction } from '../entityExtraction.js';

function clExtractTSParams(node: ASTNode, sourceCode: string): ParameterInfo[] {
  const params: ParameterInfo[] = [];
  const formal = node.children?.find((c) => c.type === 'formal_parameters');
  for (const p of formal?.children ?? []) {
    if (p.type !== 'required_parameter' && p.type !== 'optional_parameter') continue;
    const nameNode = getFieldNode(p, 'name') ?? p.children?.find((c) => c.type === 'identifier');
    const name = nameNode ? getNodeText(nameNode, sourceCode) : undefined;
    if (!name) continue;
    const typeNode = getFieldNode(p, 'type');
    const type = typeNode ? getNodeText(typeNode, sourceCode).trim() : undefined;
    params.push({ name, type, optional: p.type === 'optional_parameter', language: 'typescript' });
  }
  return params;
}

function clExtractTSInterfaceParams(node: ASTNode, sourceCode: string): ParameterInfo[] {
  const params: ParameterInfo[] = [];
  const walk = (n: ASTNode): void => {
    if (n.type === 'property_signature') {
      const nameNode = getFieldNode(n, 'name') ?? n.children?.find((c) => c.type === 'property_identifier');
      const name = nameNode ? getNodeText(nameNode, sourceCode) : undefined;
      if (!name) return;
      const typeNode = getFieldNode(n, 'type');
      const type = typeNode ? getNodeText(typeNode, sourceCode).trim() : undefined;
      const optional = n.children?.some((c) => c.type === '?') ?? false;
      params.push({ name, type, optional, language: 'typescript' });
    }
    for (const child of n.children ?? []) walk(child);
  };
  walk(node);
  return params;
}

function clExtractTSEntities(
  root: ASTNode,
  filePath: string,
  sourceCode: string,
  lang: string,
  out: CrossLanguageEntity[],
): void {
  const fileReferences = clCollectFileReferences(root, sourceCode);
  const namespaceImports = clCollectNamespaceBindings(root, sourceCode, lang);
  let lines: string[] | null = null;
  const declaredUnused = (line: number): boolean => tsDeclaredUnused(lines ??= sourceCode.split('\n'), line);
  walkAST(root, (node) => {
    if (node.type === 'function_declaration' || node.type === 'method_definition') {
      const name = clNodeName(node, sourceCode);
      if (!name) return;
      let displayName = name;
      if (node.type === 'method_definition') {
        let p: ASTNode | null = node.parent ?? null;
        while (p) {
          if (p.type === 'class_declaration') {
            const cn = clNodeName(p, sourceCode);
            if (cn) displayName = `${cn}.${name}`;
            break;
          }
          p = p.parent ?? null;
        }
      }
      const line = node.location.start.line;
      const entity = clMakeFunction({
        filePath, lang, name: displayName, line,
        signature: clSignatureText(node, sourceCode) || getNodeText(node, sourceCode),
        purpose: clBodyText(node, sourceCode),
        params: clExtractTSParams(node, sourceCode),
        callees: clCollectCallees(node, sourceCode),
        exported: isExported(node),
        complexity: calculateComplexity(node),
        isMethod: node.type === 'method_definition',
      });
      entity.metadata.fileReferences = fileReferences;
      entity.metadata.namespaceImports = namespaceImports;
      entity.metadata.isNested = clIsNestedFunction(node);
      if (declaredUnused(line)) entity.metadata.declaredUnused = true;
      out.push(entity);
      return;
    }

    if (node.type === 'variable_declarator') {
      const arrow = node.children?.find((c) => c.type === 'arrow_function');
      if (!arrow) return;
      const nameNode = node.children?.find((c) => c.type === 'identifier');
      const name = nameNode ? getNodeText(nameNode, sourceCode) : undefined;
      if (!name) return;
      const line = node.location.start.line;
      const entity = clMakeFunction({
        filePath, lang, name, line,
        signature: clSignatureText(arrow, sourceCode) || getNodeText(arrow, sourceCode),
        purpose: clBodyText(arrow, sourceCode),
        params: [],
        callees: clCollectCallees(arrow, sourceCode),
        exported: isExported(node),
        complexity: calculateComplexity(node),
      });
      entity.metadata.fileReferences = fileReferences;
      entity.metadata.namespaceImports = namespaceImports;
      entity.metadata.isNested = clIsNestedFunction(node);
      if (declaredUnused(line)) entity.metadata.declaredUnused = true;
      out.push(entity);
      return;
    }

    if (node.type === 'interface_declaration') {
      const name = clNodeName(node, sourceCode);
      if (!name) return;
      const line = node.location.start.line;
      out.push({
        id: clEntityId(filePath, 'interface', name, line),
        name,
        language: lang,
        file: filePath,
        type: 'interface',
        signature: getNodeText(node, sourceCode),
        parameters: clExtractTSInterfaceParams(node, sourceCode),
        startLine: line,
        visibility: isExported(node) ? 'public' : 'private',
        calls: [],
        calledBy: [],
        purpose: '',
        context: '',
        searchTokens: [name.toLowerCase()],
        metadata: {},
      });
      return;
    }
  });
}

/**
 * One file's entities.
 *
 * @param ast - The parsed file.
 * @param filePath - The file path stamping each entity.
 * @param sourceCode - The source text.
 * @param lang - `typescript` or `javascript`, as the entity's language.
 * @returns The file's entities.
 */
export function readTypeScriptEntities(ast: AST, filePath: string, sourceCode: string, lang: string): CrossLanguageEntity[] {
  const out: CrossLanguageEntity[] = [];
  clExtractTSEntities(ast.root, filePath, sourceCode, lang, out);
  return out;
}
