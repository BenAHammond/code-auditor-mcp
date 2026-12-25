/**
 * The Go `cross-language-entities` reader: functions and methods (with the
 * runtime-entry mark for `main` in package main and every `init`), structs
 * with their fields, and interfaces.
 */

import type { AST, ASTNode } from '../types.js';
import { goNolintCovers } from './goNolint.js';
import type { CrossLanguageEntity, ParameterInfo } from '../../facts/crossLanguage.js';
import { walkAST, getNodeText, getFieldNode, isExported } from '../adapterBridge.js';
import { cyclomaticComplexity } from '../complexity.js';
import { GO_COMPLEXITY } from './complexitySyntax.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { walkASTNodes } from '../astWalk.js';
import { clSignatureText, clBodyText, clNodeName, clEntityId, clCollectCallees, clCalleePath, clMakeFunction, type EntityGrammar } from '../entityExtraction.js';

/** Go's entity vocabulary. */
const GO_ENTITY_GRAMMAR: EntityGrammar = {
  bodies: new Set(['block']),
  calls: new Set(['call_expression']),
  nameChildren: ['identifier'],
};

/**
 * The names a Go file refers to, for name-referenced liveness: every callee
 * path and every bare identifier except a function declaration's own name.
 *
 * @param node - The file's root node.
 * @param sourceCode - The file's source text.
 * @returns The referenced names.
 */
function goFileReferences(node: ASTNode, sourceCode: string): string[] {
  const names = new Set<string>();
  walkASTNodes(node, (n) => {
    if (n.type === 'call_expression') {
      const callee = clCalleePath(n, sourceCode);
      if (callee) names.add(callee);
    } else if (n.type === 'identifier') {
      const parent = n.parent;
      const declName = parent?.type === 'function_declaration' ? getFieldNode(parent, 'name') : undefined;
      if (declName?.range[0] !== n.range[0]) {
        const text = getNodeText(n, sourceCode).trim();
        if (text && /^[A-Za-z_$][\w$]*$/.test(text)) names.add(text);
      }
    }
  });
  return [...names];
}

/**
 * The names a Go file binds to a whole imported package, so `ns.fn()` through
 * one can still resolve to the package's free function `fn`: each import's
 * alias, else the path's last segment (skipping a `vN` major-version segment;
 * also its `go-`-less, `.`-less and `-`-less spellings, since a Go package
 * name need not match its directory). Over-inclusion only keeps a call
 * resolving as it did before; under-inclusion would drop a real edge.
 *
 * @param root - The file's AST root.
 * @param sourceCode - The file's source text.
 * @returns The file's namespace binding names.
 */
function goNamespaceBindings(root: ASTNode, sourceCode: string): string[] {
  const names = new Set<string>();
  const unquote = (t: string) => t.replace(/^[`"']|[`"']$/g, '');
  walkASTNodes(root, (n) => {
    if (n.type !== 'import_spec') return;
    const alias = getFieldNode(n, 'name');
    const pathNode = getFieldNode(n, 'path');
    if (alias) {
      const a = getNodeText(alias, sourceCode).trim();
      if (a && a !== '_' && a !== '.') names.add(a);
    } else if (pathNode) {
      const segs = unquote(getNodeText(pathNode, sourceCode).trim()).split('/').filter(Boolean);
      let last = segs.pop() ?? '';
      if (/^v\d+$/.test(last) && segs.length > 0) last = segs.pop() ?? last;
      for (const cand of [last, last.replace(/^go-/, ''), last.split('.')[0], last.replace(/-/g, '')]) {
        if (/^[A-Za-z_][\w]*$/.test(cand)) names.add(cand);
      }
    }
    return false;
  });
  return [...names];
}

function clIsExportedGo(name: string): boolean {
  return name.length > 0 && name[0] === name[0].toUpperCase();
}

function clGoReceiverType(receiver: ASTNode, sourceCode: string): string | undefined {
  for (const child of receiver.children ?? []) {
    if (child.type === 'parameter_declaration') {
      const typeNode = getFieldNode(child, 'type');
      if (typeNode) return getNodeText(typeNode, sourceCode).replace(/^\*/, '');
    }
  }
  return undefined;
}

function clExtractGoParams(node: ASTNode, sourceCode: string): ParameterInfo[] {
  const params: ParameterInfo[] = [];
  const paramList = getFieldNode(node, 'parameters');
  for (const p of paramList?.children ?? []) {
    if (p.type !== 'parameter_declaration') continue;
    const nameNode = getFieldNode(p, 'name') ?? getFieldNode(p, 'type');
    const name = nameNode ? getNodeText(nameNode, sourceCode) : undefined;
    const typeNode = getFieldNode(p, 'type');
    const type = typeNode ? getNodeText(typeNode, sourceCode).trim() : undefined;
    if (!name && !type) continue;
    params.push({ name: name ?? type ?? '<unknown>', type, optional: false, language: 'go' });
  }
  return params;
}

/** One struct field as the contract and graph readers see it. */
interface StructField { name: string; type?: string; isExported?: boolean; tag?: string }

function clExtractGoStructFields(structNode: ASTNode, sourceCode: string): StructField[] {
  const fields: StructField[] = [];
  // A struct's fields are not direct children of `struct_type` — tree-sitter-go
  // wraps them in a `field_declaration_list`. Iterate one level in so the
  // per-field name/type/tag extraction actually sees them.
  for (const child of structNode.children ?? []) {
    const decls = child.type === 'field_declaration_list' ? (child.children ?? []) : [child];
    for (const f of decls) {
      if (f.type !== 'field_declaration') continue;
      const nameNode = getFieldNode(f, 'name');
      const name = nameNode ? getNodeText(nameNode, sourceCode) : undefined;
      if (!name) continue;
      const typeNode = getFieldNode(f, 'type');
      const type = typeNode ? getNodeText(typeNode, sourceCode).trim() : undefined;
      const tagNode = getFieldNode(f, 'tag');
      const tag = tagNode ? getNodeText(tagNode, sourceCode) : undefined;
      fields.push({ name, type, isExported: clIsExportedGo(name), tag });
    }
  }
  return fields;
}

function clExtractGoEntities(
  root: ASTNode,
  filePath: string,
  sourceCode: string,
  out: CrossLanguageEntity[],
): void {
  const fileReferences = goFileReferences(root, sourceCode);
  const namespaceImports = goNamespaceBindings(root, sourceCode);
  const packageClause = (root.children ?? []).find((c) => c.type === 'package_clause');
  const packageId = packageClause?.children?.find((c) => c.type === 'package_identifier');
  let lines: string[] | null = null;
  const goPackage = packageId ? getNodeText(packageId, sourceCode) : undefined;
  walkAST(root, (node) => {
    // tree-sitter-go gives a method its own node type; a file holding only
    // methods still calls things, and its calls are references.
    if (node.type === 'function_declaration' || node.type === 'method_declaration') {
      const name = clNodeName(node, sourceCode, GO_ENTITY_GRAMMAR);
      if (!name) return;
      const receiver = getFieldNode(node, 'receiver');
      const receiverType = receiver ? clGoReceiverType(receiver, sourceCode) : undefined;
      const displayName = receiverType ? `${receiverType}.${name}` : name;
      const line = node.location.start.line;
      const entity = clMakeFunction({
        filePath, lang: 'go', name: displayName, line,
        signature: clSignatureText(node, sourceCode, GO_ENTITY_GRAMMAR) || getNodeText(node, sourceCode),
        purpose: clBodyText(node, sourceCode, GO_ENTITY_GRAMMAR),
        params: clExtractGoParams(node, sourceCode),
        callees: clCollectCallees(node, sourceCode, GO_ENTITY_GRAMMAR),
        exported: clIsExportedGo(name),
        complexity: cyclomaticComplexity(getRawNode(node), GO_COMPLEXITY),
      });
      entity.metadata.fileReferences = fileReferences;
      entity.metadata.namespaceImports = namespaceImports;
      // Go's runtime calls `main` in package main (program start) and every
      // `init` (package initialisation). With no package clause read there is
      // no evidence either way, so `main` keeps the mark.
      if (node.type === 'function_declaration' && (name === 'init' || (name === 'main' && (goPackage ?? 'main') === 'main'))) {
        entity.metadata.runtimeEntry = true;
      }
      // golangci's `unused` linter suppressed on the declaration (`//nolint:unused`, or a bare `//nolint`).
      if (goNolintCovers(lines ??= sourceCode.split('\n'), line, 'unused')) entity.metadata.declaredUnused = true;
      out.push(entity);
      return;
    }

    if (node.type === 'type_declaration') {
      for (const spec of node.children ?? []) {
        if (spec.type !== 'type_spec') continue;
        const nameNode = getFieldNode(spec, 'name');
        const name = nameNode ? getNodeText(nameNode, sourceCode) : undefined;
        if (!name) continue;
        const typeNode = getFieldNode(spec, 'type');
        const line = spec.location.start.line;
        if (typeNode?.type === 'struct_type') {
          out.push({
            id: clEntityId(filePath, 'struct', name, line),
            name,
            language: 'go',
            file: filePath,
            type: 'struct',
            signature: getNodeText(spec, sourceCode),
            parameters: [],
            startLine: line,
            visibility: clIsExportedGo(name) ? 'public' : 'private',
            calls: [],
            calledBy: [],
            purpose: '',
            context: '',
            searchTokens: [name.toLowerCase()],
            metadata: { fields: clExtractGoStructFields(typeNode, sourceCode) },
          });
        } else if (typeNode?.type === 'interface_type') {
          out.push({
            id: clEntityId(filePath, 'interface', name, line),
            name,
            language: 'go',
            file: filePath,
            type: 'interface',
            signature: getNodeText(spec, sourceCode),
            parameters: [],
            startLine: line,
            visibility: clIsExportedGo(name) ? 'public' : 'private',
            calls: [],
            calledBy: [],
            purpose: '',
            context: '',
            searchTokens: [name.toLowerCase()],
            metadata: {},
          });
        }
      }
      return;
    }
  });
}

/**
 * One file's entities.
 *
 * @param ast - The parsed Go file.
 * @param filePath - The file path stamping each entity.
 * @param sourceCode - The source text.
 * @returns The file's entities.
 */
export function readGoEntities(ast: AST, filePath: string, sourceCode: string): CrossLanguageEntity[] {
  const out: CrossLanguageEntity[] = [];
  clExtractGoEntities(ast.root, filePath, sourceCode, out);
  return out;
}
