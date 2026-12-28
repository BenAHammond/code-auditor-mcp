/**
 * The TypeScript/JavaScript `cross-language-entities` reader: functions,
 * methods, classes and interfaces, with their callees, references and
 * namespace bindings.
 */

import { walkEach, walkASTNodes } from '../astWalk.js';
import type { AST, ASTNode } from '../types.js';
import type { CrossLanguageEntity, ParameterInfo } from '../../facts/crossLanguage.js';
import { walkAST, getNodeText, getFieldNode } from '../adapterBridge.js';
import { calculateComplexity } from './complexitySyntax.js';
import { isExported } from './tsDeclarations.js';
import { tsDeclaredUnused } from './unusedSuppression.js';
import { clSignatureText, clBodyText, clNodeName, clEntityId, clCollectCallees, clCalleePath, clMakeFunction, IDENT_PATH, type EntityGrammar } from '../entityExtraction.js';

/** TypeScript/JavaScript's entity vocabulary. */
export const TS_ENTITY_GRAMMAR: EntityGrammar = {
  bodies: new Set(['statement_block']),
  calls: new Set(['call_expression']),
  nameChildren: ['identifier', 'property_identifier'],
};

/**
 * Whether a function is declared inside another function (a closure).
 *
 * @param node - A function node.
 * @returns True when an enclosing function exists.
 */
function clIsNestedFunction(node: ASTNode): boolean {
  let p: ASTNode | null = node.parent ?? null;
  while (p) {
    const t = p.type;
    if (
      t === 'function_declaration' ||
      t === 'method_definition' ||
      t === 'arrow_function' ||
      t === 'function_expression'
    ) {
      return true;
    }
    p = p.parent ?? null;
  }
  return false;
}

/** Declarations whose `name` field binds an identifier rather than referencing it. */
const TS_DECLARATION_PARENTS = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'function',
  'class_declaration',
  'class',
  'variable_declarator',
]);

/**
 * The identifiers a TypeScript/JavaScript file refers to, for name-referenced liveness.
 *
 * @param node - The file's root node.
 * @param sourceCode - The file's source text.
 * @returns The referenced names.
 */
function tsFileReferences(node: ASTNode, sourceCode: string): string[] {
  const names = new Set<string>();
  walkASTNodes(node, (n) => {
    const t = n.type;
    if (t === 'call_expression') {
      const callee = clCalleePath(n, sourceCode);
      if (callee) names.add(callee);
    } else if (t === 'jsx_opening_element' || t === 'jsx_self_closing_element') {
      const nameNode = getFieldNode(n, 'name') ?? n.children?.[0];
      const text = nameNode ? getNodeText(nameNode, sourceCode).trim() : '';
      if (text && IDENT_PATH.test(text)) names.add(text);
    } else if (t === 'identifier') {
      // A bare identifier used as a value is a reference to whatever it names:
      // an argument (`arr.map(singularize)`), an array element, an export
      // (`export default LoginPage`, `export { consoleREPL }`), an assignment
      // (`module.exports = batchInsert`), an operand (`config.wrap || wrapEscape`)
      // or a JSX attribute value (`FallbackComponent={RootErrorFallback}`). Only
      // a declaration's own name (`function foo`, `const foo =`, `class Foo`) is
      // not a reference to it. Member accesses are `property_identifier` nodes
      // and never reach here. Orphan detection needs every value position: an
      // uncalled function reached only this way is live, and once orphan-ness
      // keys on inbound edges alone, nothing else stands in for this evidence.
      const parent = n.parent;
      const declName =
        parent && TS_DECLARATION_PARENTS.has(parent.type) ? getFieldNode(parent, 'name') : undefined;
      if (declName?.range[0] !== n.range[0]) {
        const text = getNodeText(n, sourceCode).trim();
        if (text && /^[A-Za-z_$][\w$]*$/.test(text)) names.add(text);
      }
    } else if (t === 'shorthand_property_identifier') {
      // `{ isValidHostname }` — the shorthand key doubles as a reference to the
      // in-scope function of the same name. A function wired up only through an
      // object literal (`FORMAT_VALIDATORS`) has no call edge, so without this
      // it reads orphaned even though it is genuinely referenced.
      const text = getNodeText(n, sourceCode).trim();
      if (text && /^[A-Za-z_$][\w$]*$/.test(text)) names.add(text);
    } else if (t === 'pair') {
      // `{ key: value }` — the *value* may be a bare identifier referencing a
      // function (`{ hostname: isValidHostname }`); the key is a property name,
      // not a reference, and must not be added.
      const value = getFieldNode(n, 'value');
      if (value?.type === 'identifier') {
        const text = getNodeText(value, sourceCode).trim();
        if (text && /^[A-Za-z_$][\w$]*$/.test(text)) names.add(text);
      }
    }
  });
  return [...names];
}

/**
 * The names a TypeScript/JavaScript file binds to a whole module, so that
 * `ns.fn()` through one can still resolve to the module's free function `fn`
 * while any other member call (`client.conversations.history()`) cannot:
 * `import * as ns from '…'`, `import ns = require('…')` and
 * `const ns = require('…')`.
 *
 * @param root - The file's AST root.
 * @param sourceCode - The file's source text.
 * @returns The file's namespace binding names.
 */
function tsNamespaceBindings(root: ASTNode, sourceCode: string): string[] {
  const names = new Set<string>();
  walkASTNodes(root, (n) => {
    const t = n.type;
    if (t === 'namespace_import' || t === 'import_require_clause') {
      const id = n.children?.find((c) => c.type === 'identifier');
      if (id) names.add(getNodeText(id, sourceCode).trim());
    } else if (t === 'variable_declarator') {
      const nameNode = getFieldNode(n, 'name');
      const value = getFieldNode(n, 'value');
      if (nameNode?.type === 'identifier' && value?.type === 'call_expression') {
        const fn = getFieldNode(value, 'function') ?? value.children?.[0];
        if (fn && getNodeText(fn, sourceCode).trim() === 'require') {
          names.add(getNodeText(nameNode, sourceCode).trim());
        }
      }
    }
  });
  return [...names];
}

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
  walkEach<ASTNode>(node, (x) => x.children, (n) => {
    if (n.type === 'property_signature') {
      const nameNode = getFieldNode(n, 'name') ?? n.children?.find((c) => c.type === 'property_identifier');
      const name = nameNode ? getNodeText(nameNode, sourceCode) : undefined;
      if (!name) return false;
      const typeNode = getFieldNode(n, 'type');
      const type = typeNode ? getNodeText(typeNode, sourceCode).trim() : undefined;
      const optional = n.children?.some((c) => c.type === '?') ?? false;
      params.push({ name, type, optional, language: 'typescript' });
    }
  });
  return params;
}

function clExtractTSEntities(
  root: ASTNode,
  filePath: string,
  sourceCode: string,
  lang: string,
  out: CrossLanguageEntity[],
): void {
  const fileReferences = tsFileReferences(root, sourceCode);
  const namespaceImports = tsNamespaceBindings(root, sourceCode);
  let lines: string[] | null = null;
  const declaredUnused = (line: number): boolean => tsDeclaredUnused(lines ??= sourceCode.split('\n'), line);
  walkAST(root, (node) => {
    if (node.type === 'function_declaration' || node.type === 'method_definition') {
      const name = clNodeName(node, sourceCode, TS_ENTITY_GRAMMAR);
      if (!name) return;
      let displayName = name;
      if (node.type === 'method_definition') {
        let p: ASTNode | null = node.parent ?? null;
        while (p) {
          if (p.type === 'class_declaration') {
            const cn = clNodeName(p, sourceCode, TS_ENTITY_GRAMMAR);
            if (cn) displayName = `${cn}.${name}`;
            break;
          }
          p = p.parent ?? null;
        }
      }
      const line = node.location.start.line;
      const entity = clMakeFunction({
        filePath, lang, name: displayName, line,
        signature: clSignatureText(node, sourceCode, TS_ENTITY_GRAMMAR) || getNodeText(node, sourceCode),
        purpose: clBodyText(node, sourceCode, TS_ENTITY_GRAMMAR),
        params: clExtractTSParams(node, sourceCode),
        callees: clCollectCallees(node, sourceCode, TS_ENTITY_GRAMMAR),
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
        signature: clSignatureText(arrow, sourceCode, TS_ENTITY_GRAMMAR) || getNodeText(arrow, sourceCode),
        purpose: clBodyText(arrow, sourceCode, TS_ENTITY_GRAMMAR),
        params: [],
        callees: clCollectCallees(arrow, sourceCode, TS_ENTITY_GRAMMAR),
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
      const name = clNodeName(node, sourceCode, TS_ENTITY_GRAMMAR);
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
