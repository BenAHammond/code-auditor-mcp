/**
 * Tree-sitter TypeScript/JavaScript adapter implementing the LanguageAdapter interface.
 *
 * Uses web-tree-sitter WASM parsers behind the adapter seam — no TypeScript compiler API.
 * Supports .ts, .tsx, .js, and .jsx files.
 *
 * The adapter is split across a leaf-first inheritance chain (Spec-33
 * interface-segregation): each link contributes a cohesive slice of the
 * adapter so no single class exceeds the SOLID class-size threshold.
 * Ancestors hold the tree-traversal, extraction, and scope-resolution
 * primitives; descendants compose them into the public LanguageAdapter
 * surface. The mutually-recursive cross-function safety cluster is
 * co-located in TsSafetyAnalysis (TypeScript forbids a base class calling a
 * subclass method, so those must live in one class).
 */

import { scanParsedFile, DEFAULT_OPTIONS as DEFAULT_COMPONENT_SCAN } from './reactComponentScan.js';
import { walkASTNodes, walkEach } from '../astWalk.js';
import type { FunctionBlock } from '../../facts/symbols.js';
import { functionBlocksOf, type BlockGrammar } from '../tree-sitter/blockStatements.js';
import type { SyntaxNode } from '../tree-sitter/syntaxTree.js';
import { constOfLoopSource, contentWrites, fieldReadOperand, objectValuesSafe } from './tsLiteralTables.js';
import {
  fileFunction, importedCallee, memberCheckedByValidator, tsGuardToken, validatesArgument,
  type ImportedGuardCall,
} from './tsValidators.js';
import { tsExportedValues } from './tsExportedValues.js';
import { parseWithRecovery } from '../tree-sitter/parser.js';
import { toASTNode, toSourceLocation } from '../tree-sitter/converter.js';
import { cyclomaticComplexity } from '../complexity.js';
import { TS_COMPLEXITY } from './complexitySyntax.js';
import { boundNames, type BindingLists } from '../tree-sitter/bindingNames.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import type { AST, ASTNode, ClassInfo, DynamicPart, ExportInfo, ExportedValueInfo, ComponentDetail, FunctionInfo, ImportInfo, ImportSpecifier, InterfaceInfo, LanguageAdapter, NodePattern, ParameterInfo, PropertyInfo, ResolvedConstant, LoopShape, DeclaredBinding } from '../types.js';
import { NOT_A_LOOP } from '../types.js';
import { tsDeclaredBindings } from './declaredBindings.js';
import { admitsOnlyIdentifierText } from '../identifierPattern.js';
import { isFieldOnlyWrittenSafe } from './tsFieldWrites.js';
import { listedArguments } from '../tree-sitter/callArguments.js';
import { advancesFromWholeResult } from '../loopCursor.js';
import { tsHandedHandle } from './tsHandedHandle.js';
import { tsRepeatingLoops } from './tsLoopRepeats.js';
import { type ShapeGrammar, withShapes } from '../syntaxShape.js';
import { TS_VOCABULARY } from './vocabulary.js';
import { astFromParse, parseSyncWithGrammar } from '../tree-sitter/astFromParse.js';
import { findMatchingNodes } from '../nodeIndex.js';
import { NPM_ECOSYSTEM } from './packageEcosystem.js';
import { TS_MODULE_SYSTEM, tsEntryPoints } from './moduleSystem.js';
import { extractModuleExport, type StaticExtractResult } from './staticObjectExtract.js';
import { TS_FUNCTION_NODES } from './functionNodes.js';

/** TypeScript/JavaScript nodes that bind a name in the enclosing function. */
const TS_BINDING_LISTS: BindingLists = {
  variable_declarator: (n) => [n.childForFieldName('name')],
  required_parameter: (n) => [n.childForFieldName('pattern')],
  optional_parameter: (n) => [n.childForFieldName('pattern')],
};

/** The binding positions a TypeScript/JavaScript loop can declare a name in:
 *  each yields the pattern, whose every name is bound (`const { id, ...rest }`). */
const TS_LOOP_BINDING_TARGETS: Readonly<Record<string, (n: SyntaxNode) => SyntaxNode | null>> = {
  variable_declarator: (n) => n.childForFieldName('name'),
  required_parameter: (n) => n.childForFieldName('pattern'),
  optional_parameter: (n) => n.childForFieldName('pattern'),
  for_in_statement: (n) => n.childForFieldName('left'),
  arrow_function: (n) => n.childForFieldName('parameter'),
  catch_clause: (n) => n.childForFieldName('parameter'),
};

/** Every name a loop declares for itself (see `LoopShape.binds`): all the
 *  identifiers in each binding pattern inside it, defaults included, so it
 *  errs towards too many. */
function tsLoopBinds(loop: SyntaxNode): Set<string> {
  const names = new Set<string>();
  const stack: SyntaxNode[] = [loop];
  while (stack.length > 0) {
    const n = stack.pop() as SyntaxNode;
    const target = TS_LOOP_BINDING_TARGETS[n.type]?.(n);
    if (target) {
      const leaves: SyntaxNode[] = [target];
      while (leaves.length > 0) {
        const leaf = leaves.pop() as SyntaxNode;
        if (leaf.type === 'identifier' || leaf.type === 'shorthand_property_identifier_pattern') names.add(leaf.text);
        for (const c of leaf.namedChildren) if (c) leaves.push(c);
      }
    }
    for (const c of n.namedChildren) if (c) stack.push(c);
  }
  return names;
}

/**
 * Whether an import statement is `import type …`: the anonymous `type` keyword
 * sits on the statement itself (distinct from `import { type X }`, whose `type`
 * lives on the specifier). A type-only import erases at compile time, so it is
 * a separate declaration kind from a value import of the same module.
 */
function isTypeOnlyImport(node: SyntaxNode): boolean {
  return node.children.some((child) => !child.isNamed && child.type === 'type');
}

/** True when the node is, or within two wrappers holds, a JSX element or fragment. */
function holdsJsx(node: SyntaxNode, depth = 0): boolean {
  if (/^jsx_(element|self_closing_element|fragment)$/.test(node.type)) return true;
  return depth < 2 && node.namedChildren.some((c) => c !== null && holdsJsx(c, depth + 1));
}

/** TypeScript's statement vocabulary for a function's largest blocks. */
const TS_BLOCKS: BlockGrammar = {
  kinds: {
    if_statement: 'if',
    switch_statement: 'switch',
    for_statement: 'loop',
    for_in_statement: 'loop',
    while_statement: 'loop',
    do_statement: 'loop',
    try_statement: 'try',
    return_statement: 'return',
    lexical_declaration: 'declaration',
    variable_declaration: 'declaration',
    expression_statement: 'call',
    call_expression: 'call',
  },
  comments: new Set(['comment']),
  statementBodies: new Set(['statement_block']),
  returnedValues: new Set(['jsx_element', 'jsx_self_closing_element', 'jsx_fragment', 'parenthesized_expression']),
  returnsMarkup: (node) => holdsJsx(node),
};

/** Where TypeScript/JavaScript keeps calls, member accesses and string literals. */
const TS_SHAPES: ShapeGrammar = {
  calls: { call_expression: 'function' },
  identifiers: new Set(['identifier']),
  members: { member_expression: ['object', 'property'] },
  escapedStrings: new Set(['string', 'template_string']),
  rawStrings: new Set(),
  interpolations: new Set(['template_substitution']),
  templates: new Set(['template_string']),
  constructions: { new_expression: 'constructor' },
  calleeWrappers: new Set(['await_expression']),
  records: {
    object: {
      entries: { pair: 'key', shorthand_property_identifier: '', method_definition: 'name' },
      values: { pair: 'value', shorthand_property_identifier: '' },
    },
  },
  declarators: { variable_declarator: ['name', 'value'] },
  parentheses: new Set(['parenthesized_expression']),
  awaits: new Set(['await_expression']),
  assertions: new Set(['non_null_expression', 'as_expression', 'satisfies_expression']),
  indexes: { subscript_expression: 'object' },
  forEach: { for_in_statement: { element: 'left', iterable: 'right', body: 'body' } },
  functions: new Set([
    'function_declaration', 'function_expression', 'arrow_function', 'method_definition',
    'generator_function_declaration', 'generator_function',
  ]),
  assignments: { variable_declarator: ['name', 'value'], assignment_expression: ['left', 'right'] },
  plainLiterals: new Set(['string', 'template_string', 'number', 'true', 'false', 'null', 'undefined']),
  nonTextValues: new Set([
    'number', 'true', 'false', 'null', 'undefined', 'object', 'array', 'regex',
    'arrow_function', 'function_expression', 'function', 'generator_function', 'class',
    'spread_element',
  ]),
  returns: new Set(['return_statement']),
  spreads: new Set(['spread_element']),
  comments: new Set(['comment']),
  statementBoundaries: new Set([
    'expression_statement', 'variable_declarator', 'return_statement', 'lexical_declaration',
    'for_statement', 'for_in_statement', 'while_statement', 'statement_block',
  ]),
  controlBlocks: new Set([
    'if_statement', 'for_statement', 'for_in_statement', 'while_statement', 'do_statement', 'switch_statement', 'try_statement',
  ]),
  declarationGroups: new Set(['lexical_declaration', 'variable_declaration']),
  binaries: new Set(['binary_expression']),
  conditionals: new Set(['ternary_expression']),
};

// ---------------------------------------------------------------------------
// Source code storage
// ---------------------------------------------------------------------------

/**
 * Source code indexed by AST, so methods that only receive an AST
 * can recover the original source text.
 */
const sourceCodeMap = new WeakMap<AST, string>();

/**
 * A sentinel ASTNode standing in for a provably-constant string.  Used when
 * binding `.map()` callback element parameters (which iterate a static array)
 * during cross-function safety analysis: the element is unknown but its value
 * is constrained to the array's compile-time elements, so it is safe to embed
 * in a SQL fragment the same way a literal is.
 */
const SAFE_STRING_NODE: ASTNode = {
  type: 'string',
  range: [-1, -1],
  location: { start: { line: 0, column: 0 }, end: { line: 0, column: 0 } },
};

/** Each parsed tree's nodes by tree-sitter node id, built on the first lookup; kept as long as the tree is. */
const PARSED_BY_RAW_ID = new WeakMap<ASTNode, Map<number, ASTNode>>();

// ---------------------------------------------------------------------------
// Traversal + primitive helpers
// ---------------------------------------------------------------------------

class TsTraversalHelpers {
  /** Walk all ASTNodes in a tree (depth-first). */
  protected walk(node: ASTNode, visitor: (node: ASTNode) => void): void {
    walkASTNodes(node, (n) => visitor(n));
  }

  /** Find the first named child matching one of the given types. */
  protected findFirstNamedChild(
    node: SyntaxNode,
    types: string | string[]
  ): SyntaxNode | null {
    const typeSet = Array.isArray(types) ? new Set(types) : new Set([types]);
    for (const child of node.namedChildren) {
      if (typeSet.has(child.type)) return child;
    }
    return null;
  }

  /** Check if node has a direct child (named or anonymous) with the given text. */
  protected hasChild(node: SyntaxNode, text: string): boolean {
    for (const child of node.children) {
      if (child.text === text || child.type === text) return true;
    }
    return false;
  }

  /** Check if a node has an `async` modifier keyword. */
  protected hasModifier(node: SyntaxNode, modifier: string): boolean {
    for (const child of node.children) {
      if (!child.isNamed && child.type === modifier) return true;
      // tree-sitter may represent modifiers as named decorator/modifier nodes
      if (
        child.isNamed &&
        (child.type === modifier ||
          child.type === 'accessibility_modifier' ||
          child.type === 'override_modifier' ||
          child.type === 'readonly' ||
          child.type === 'static' ||
          child.type === 'abstract')
      ) {
        if (child.text === modifier) return true;
      }
    }
    return false;
  }

  /**
   * Check if a node is under an export_statement: directly (`export function f`), or as the
   * value a declaration it exports binds (`export const f = () => …`, the arrow's parent being
   * the declarator, not the export).
   */
  protected isNodeExported(node: SyntaxNode): boolean {
    const parent = node.parent;
    if (parent?.type === 'export_statement') return true;
    if (parent?.type === 'variable_declarator' && parent.childForFieldName?.('value')?.id === node.id) {
      const declaration = parent.parent;
      if ((declaration?.type === 'lexical_declaration' || declaration?.type === 'variable_declaration') && declaration.parent?.type === 'export_statement') return true;
    }

    // Also check for `export` keyword on the node itself (TS module syntax)
    for (const child of node.children) {
      if (!child.isNamed && child.type === 'export') return true;
    }
    return false;
  }

  protected extractParameters(
    node: SyntaxNode
  ): ParameterInfo[] {
    const params: ParameterInfo[] = [];
    const formalParams = node.childForFieldName?.('parameters');

    if (!formalParams) return params;

    for (const child of formalParams.namedChildren) {
      if (child.type === 'required_parameter' || child.type === 'optional_parameter') {
        const paramNode = child.childForFieldName?.('pattern');
        const name = paramNode?.text ?? child.firstNamedChild?.text;
        const typeNode = child.childForFieldName?.('type');
        const defaultValue = child.childForFieldName?.('value')?.text;
        // A caller may leave out a `b?` and a `c = 2` alike.
        const isOptional = child.type === 'optional_parameter' || defaultValue !== undefined;

        if (name) {
          params.push({
            name,
            type: typeNode?.text.replace(/^:\s*/, ''),
            optional: isOptional,
            defaultValue,
          });
        }
      }
    }

    return params;
  }

  /** Extract ordered parameter names from a function node. */
  protected getParamNames(fnNode: ASTNode): string[] {
    const raw = getRawNode(fnNode);
    const paramsNode = raw.childForFieldName('parameters');
    if (!paramsNode) return [];
    const names: string[] = [];
    for (const child of paramsNode.namedChildren) {
      if (child.type === 'identifier') {
        names.push(child.text);
        continue;
      }
      const pattern = child.childForFieldName('pattern');
      if (pattern && pattern.type === 'identifier') {
        names.push(pattern.text);
        continue;
      }
      for (const c of child.namedChildren) {
        if (c.type === 'identifier') { names.push(c.text); break; }
      }
    }
    return names;
  }

  /** Wrap a raw tree-sitter node into a detached ASTNode for local analysis. */
  protected wrapRaw(raw: SyntaxNode | null): ASTNode | null {
    if (!raw) return null;
    return toASTNode(raw, undefined, 'typescript');
  }

  /** Return the ASTNodes for a call expression's arguments. */
  protected getCallArgASTNodes(callNode: ASTNode): ASTNode[] {
    const raw = getRawNode(callNode);
    const argsNode = raw.childForFieldName('arguments');
    if (!argsNode) return [];
    return argsNode.namedChildren.map((c) => this.wrapRaw(c) as ASTNode);
  }
}

// ---------------------------------------------------------------------------
// Name / type / documentation extraction
// ---------------------------------------------------------------------------

class TsNameDocumentation extends TsTraversalHelpers {
  /** Extract the name/identifier from a tree-sitter SyntaxNode. */
  protected extractName(node: SyntaxNode): string | null {
    switch (node.type) {
      case 'function_declaration':
      case 'generator_function_declaration':
      case 'class_declaration':
      case 'abstract_class_declaration':
      case 'interface_declaration':
      case 'enum_declaration':
      case 'type_alias_declaration':
        return this.resolveNameField(node, ['identifier', 'type_identifier']);

      case 'method_definition':
      case 'public_field_definition':
        return this.resolveNameField(node, ['property_identifier', 'string']);

      case 'variable_declarator':
        return this.resolveNameField(node, []);

      case 'lexical_declaration':
      case 'variable_declaration': {
        for (const child of node.namedChildren) {
          if (child.type === 'variable_declarator') {
            return this.extractName(child);
          }
        }
        return null;
      }

      case 'arrow_function': {
        const parent = node.parent;
        return parent?.type === 'variable_declarator' ? this.extractName(parent) : null;
      }

      case 'function_expression': {
        const nameNode = node.childForFieldName?.('name');
        if (nameNode) return nameNode.text;
        const parent = node.parent;
        return parent?.type === 'variable_declarator' ? this.extractName(parent) : null;
      }

      case 'property_identifier':
        return node.text;

      case 'identifier':
        return node.text;

      default:
        return null;
    }
  }

  /** Return `node`'s `name` field text, else the first named child whose type
   *  is in `fallbackTypes` (stripping quotes from `string` children). */
  protected resolveNameField(node: SyntaxNode, fallbackTypes: string[]): string | null {
    const nameNode = node.childForFieldName?.('name');
    if (nameNode) return nameNode.text;
    for (const child of node.namedChildren) {
      if (fallbackTypes.includes(child.type)) {
        return child.type === 'string'
          ? child.text.replace(/^["']|["']$/g, '')
          : child.text;
      }
    }
    return null;
  }

  /** Extract a type annotation string from a node. */
  protected extractTypeAnnotation(node: SyntaxNode): string | null {
    // Function return type
    if (
      node.type === 'function_declaration' ||
      node.type === 'method_definition' ||
      node.type === 'arrow_function'
    ) {
      const returnType = node.childForFieldName?.('return_type');
      if (returnType) {
        return returnType.text.replace(/^:\s*/, '').trim();
      }
    }

    // Variable / parameter type annotation
    const typeAnnotation = node.childForFieldName?.('type');
    if (typeAnnotation) {
      return typeAnnotation.text.replace(/^:\s*/, '').trim();
    }

    // Named children that are type_annotation
    for (const child of node.namedChildren) {
      if (child.type === 'type_annotation') {
        return child.text.replace(/^:\s*/, '').trim();
      }
    }

    return null;
  }

  /** Extract JSDoc or leading comment from a node. */
  protected extractDocumentation(node: SyntaxNode): string | null {
    // An arrow or function expression a declaration binds (`const f = () => …`) is documented
    // above that declaration.
    if (node.parent?.type === 'variable_declarator' && node.parent.childForFieldName?.('value')?.id === node.id) {
      const declaration = node.parent.parent;
      if (declaration?.type === 'lexical_declaration' || declaration?.type === 'variable_declaration') {
        return this.extractDocumentation(declaration);
      }
    }
    const parent = node.parent;
    if (!parent) return null;
    const name = node.childForFieldName?.('name')?.text;

    // Find the node's position among its parent's children by using
    // treeSitter's .equals() — reference equality (===) doesn't hold
    // across different access paths (e.g. node.parent gives a different
    // JS wrapper than accessing through the parent's .children array).
    // We hold the parent's children array in `siblings` to get stable
    // wrappers; look backwards from the node's index for comment nodes.
    const siblings = parent.children;
    let myIndex = -1;
    for (let i = 0; i < siblings.length; i++) {
      if (siblings[i].equals(node)) {
        myIndex = i;
        break;
      }
    }

    if (myIndex === -1) return null;

    // Look backwards through siblings for /** JSDoc comment nodes.
    // Only /**-prefixed comments are JSDoc — // and /* are not.
    const comments: string[] = [];
    for (let i = myIndex - 1; i >= 0; i--) {
      const sibling = siblings[i];
      if (sibling.type === 'comment' && sibling.text.trimStart().startsWith('/**')) {
        comments.unshift(sibling.text);
      } else if (sibling.type === 'decorator' || isOverloadOf(sibling, name)) {
        // `/** doc */ @Log() get()`: a member's decorators sit between its doc and it; and an
        // overloaded function's doc sits on its first signature, above the others.
        continue;
      } else if (sibling.isNamed) {
        // Stop at the first non-comment, named sibling
        break;
      }
      // Continue past non-named tokens (whitespace, semicolons, etc.)
    }

    if (comments.length > 0) {
      const text = comments.join('\n').trim();
      return this.cleanCommentText(text);
    }

    // When the parent is `export_statement`, the JSDoc lives at the grandparent
    // (program) level as a sibling of the wrapper — ascend and look for it.
    return this.findExportStatementDoc(parent, name);
  }

  /** When `parent` is an `export_statement`, find an adjacent /** JSDoc comment
   *  at the grandparent level. Adjacency guard (comment ends on line L, wrapper
   *  starts on L+1) prevents misattributing file-level comments. */
  private findExportStatementDoc(parent: SyntaxNode, name?: string): string | null {
    if (parent.type !== 'export_statement' || !parent.parent) return null;
    const gpSiblings = parent.parent.children;
    let parentIndex = -1;
    for (let i = 0; i < gpSiblings.length; i++) {
      if (gpSiblings[i].equals(parent)) {
        parentIndex = i;
        break;
      }
    }
    if (parentIndex <= 0) return null;
    // The row the doc must end just above: the wrapper's, or its first overload signature's.
    let anchorRow = parent.startPosition.row;
    for (let i = parentIndex - 1; i >= 0; i--) {
      const sibling = gpSiblings[i];
      if (sibling.type === 'comment' && sibling.text.trimStart().startsWith('/**')) {
        if (sibling.endPosition.row + 1 === anchorRow) {
          return this.cleanCommentText(sibling.text);
        }
        break; // Found a comment but not adjacent — stop looking
      } else if (isOverloadOf(sibling, name)) {
        anchorRow = sibling.startPosition.row;
      } else if (sibling.isNamed) {
        break; // Stop at named siblings
      }
    }
    return null;
  }

  /** Strip comment syntax markers. */
  protected cleanCommentText(comment: string): string {
    // Block comments: /* ... */ or /** ... */
    if (comment.startsWith('/*')) {
      let inner = comment.slice(2, -2);
      // Strip leading asterisks
      inner = inner
        .split('\n')
        .map((line) => line.replace(/^\s*\*\s?/, ''))
        .join('\n');
      return inner.trim();
    }
    // Line comments: //
    if (comment.startsWith('//')) {
      return comment.replace(/^\/\/\s*/, '').trim();
    }
    return comment.trim();
  }
}

// ---------------------------------------------------------------------------
// Extraction builders (functions, classes, imports, exports, interfaces)
// ---------------------------------------------------------------------------

class TsExtraction extends TsNameDocumentation {
  /**
   * A TypeScript function or method node's parameters (name, declared type,
   * optional, default), as extractFunctions reports them.
   *
   * @param fn - A function or method node.
   * @returns The parameters, or nothing for a node without a parameter list.
   */
  functionParameters(fn: ASTNode): ParameterInfo[] {
    return this.extractParameters(getRawNode(fn));
  }

  /**
   * A TypeScript function or method's declared return type.
   * @param fn - The function node.
   * @returns The annotation's text without its colon, or undefined.
   */
  functionReturnType(fn: ASTNode): string | undefined {
    return getRawNode(fn).childForFieldName?.('return_type')?.text.replace(/^:\s*/, '').trim() || undefined;
  }

  /**
   * Does a function hand its caller a value: an arrow with an expression body,
   * or a `return <expr>` in its own body (not in a nested function or class)?
   *
   * @param fn - The function node.
   * @returns True when some path returns a value.
   */
  functionReturnsValue(fn: ASTNode): boolean {
    const body = getRawNode(fn).childForFieldName?.('body');
    if (!body) return false;
    if (body.type !== 'statement_block') return true;
    const pending = [...body.namedChildren];
    for (let n = pending.pop(); n; n = pending.pop()) {
      if (n.type === 'return_statement' && n.namedChildCount > 0) return true;
      if (!TS_OWN_SCOPES.has(n.type)) pending.push(...n.namedChildren);
    }
    return false;
  }

  /**
   * A TypeScript function or method's largest top-level blocks.
   *
   * @param fn - A function or method node.
   * @returns The blocks, or nothing when no block dominates.
   */
  functionBlocks(fn: ASTNode): FunctionBlock[] {
    return functionBlocksOf(fn, TS_BLOCKS);
  }

  protected buildFunctionInfo(
    node: SyntaxNode,
  ): FunctionInfo | null {
    const name = this.extractName(node);
    if (name === null && node.type !== 'arrow_function') return null;

    const isAsync = this.hasModifier(node, 'async');
    const isMethod = node.type === 'method_definition';
    const isExported = this.isNodeExported(node);
    const returnType = this.extractTypeAnnotation(node);
    const jsDoc = this.extractDocumentation(node);
    const className = isMethod ? this.getEnclosingClassName(node) : undefined;

    const parameters = this.extractParameters(node);

    return {
      name: name ?? '<anonymous>',
      location: toSourceLocation(node),
      parameters,
      returnType: returnType ?? undefined,
      isAsync,
      isExported,
      isMethod,
      className,
      jsDoc: jsDoc ?? undefined,
    };
  }

  protected buildClassInfo(
    node: SyntaxNode,
  ): ClassInfo | null {
    const name = this.extractName(node);
    if (!name) return null;

    const isAbstract = this.hasModifier(node, 'abstract');
    const isExported = this.isNodeExported(node);
    const jsDoc = this.extractDocumentation(node);

    // Extract extends / implements.
    // tree-sitter-typescript nests these under a `class_heritage` child whose
    // `extends_clause`/`implements_clause` children carry no field name, so
    // `node.childForFieldName('extends')` returns undefined. Navigate by node
    // type instead.
    let extendsName: string | undefined;
    let implementsList: string[] | undefined;
    const heritage = node.namedChildren.find((c: SyntaxNode) => c.type === 'class_heritage');
    if (heritage) {
      const extendsClause = heritage.namedChildren.find((c: SyntaxNode) => c.type === 'extends_clause');
      const firstTypeChild = extendsClause?.namedChildren[0];
      if (firstTypeChild) {
        extendsName = firstTypeChild.text;
      }

      const implementsClause = heritage.namedChildren.find((c: SyntaxNode) => c.type === 'implements_clause');
      if (implementsClause) {
        implementsList = implementsClause.namedChildren.map((c: SyntaxNode) => c.text);
      }
    }

    const classBody = node.childForFieldName?.('body');
    const { methods, properties } = classBody
      ? this.buildClassMembers(classBody, name)
      : { methods: [], properties: [] };

    return {
      name,
      location: toSourceLocation(node),
      methods,
      properties,
      extends: extendsName,
      implements: implementsList,
      isAbstract,
      isExported,
      jsDoc: jsDoc ?? undefined,
    };
  }

  /** Build method/property lists from a class body's members. */
  private buildClassMembers(
    classBody: SyntaxNode,
    className: string
  ): { methods: FunctionInfo[]; properties: PropertyInfo[] } {
    const methods: FunctionInfo[] = [];
    const properties: PropertyInfo[] = [];
    for (const member of classBody.namedChildren) {
      if (member.type === 'method_definition') {
        const fnInfo = this.buildFunctionInfo(member);
        if (fnInfo) {
          fnInfo.className = className;
          fnInfo.isMethod = true;
          methods.push(fnInfo);
        }
      } else if (member.type === 'public_field_definition') {
        const propInfo = this.buildPropertyInfo(member);
        if (propInfo) properties.push(propInfo);
      }
    }
    return { methods, properties };
  }

  protected buildPropertyInfo(node: SyntaxNode): PropertyInfo | null {
    const name = this.extractName(node);
    if (!name) return null;

    let visibility: 'public' | 'private' | 'protected' | undefined;
    if (this.hasModifier(node, 'private')) visibility = 'private';
    else if (this.hasModifier(node, 'protected')) visibility = 'protected';
    else if (this.hasModifier(node, 'public')) visibility = 'public';

    const isStatic = this.hasModifier(node, 'static');
    const isReadonly = this.hasModifier(node, 'readonly');
    const type = this.extractTypeAnnotation(node);

    return {
      name,
      type: type ?? undefined,
      visibility,
      isStatic,
      isReadonly,
    };
  }

  protected buildImportInfo(
    node: SyntaxNode,
    _sourceCode: string
  ): ImportInfo | null {
    // `import db = require('./db')`: the binding takes the module's `export =`, its default.
    const requireClause = node.namedChildren.find((c) => c.type === 'import_require_clause');
    if (requireClause) {
      const id = requireClause.namedChildren.find((c) => c.type === 'identifier');
      const required = requireClause.namedChildren.find((c) => c.type === 'string');
      if (!id || !required) return null;
      return {
        source: required.text.slice(1, -1),
        specifiers: [{ name: id.text, isDefault: true, isNamespace: false }],
        location: toSourceLocation(node),
        isImportEquals: true,
        isTypeOnly: isTypeOnlyImport(node),
      };
    }

    // import source
    const sourceNode = node.childForFieldName?.('source');
    if (!sourceNode) return null;

    const source = sourceNode.text.slice(1, -1); // strip quotes
    const specifiers: ImportSpecifier[] = [];
    for (const child of node.namedChildren) {
      this.collectImportSpecifiers(child, specifiers);
    }

    const isTypeOnly = isTypeOnlyImport(node);

    return {
      source,
      specifiers,
      location: toSourceLocation(node),
      isTypeOnly,
    };
  }

  /** Recursively collect import specifiers (default / named / namespace).
   *  Tree-sitter nests named imports inside import_clause -> named_imports. */
  private collectImportSpecifiers(
    child: SyntaxNode,
    specifiers: ImportSpecifier[]
  ): void {
    if (child.type === 'import_specifier') {
      const nameNode = child.childForFieldName?.('name');
      const aliasNode = child.childForFieldName?.('alias');
      if (nameNode) {
        specifiers.push({
          name: nameNode.text,
          alias: aliasNode?.text,
          isDefault: false,
          isNamespace: false,
        });
      }
    } else if (child.type === 'namespace_import') {
      // `* as ns`: the grammar gives the identifier no field name.
      const nameNode = child.childForFieldName?.('name') ?? child.namedChildren.find((c) => c.type === 'identifier');
      if (nameNode) {
        specifiers.push({
          name: nameNode.text,
          isDefault: false,
          isNamespace: true,
        });
      }
    } else if (child.type === 'import_clause') {
      // Default import: `import foo from '...'` — import_clause children include
      // an identifier for the default binding and optionally named_imports for
      // mixed imports (`import foo, { bar }`).
      for (const grandchild of child.namedChildren) {
        if (grandchild.type === 'identifier') {
          specifiers.push({
            name: grandchild.text,
            isDefault: true,
            isNamespace: false,
          });
        } else {
          this.collectImportSpecifiers(grandchild, specifiers);
        }
      }
    } else {
      // Recurse into containers: import_clause, named_imports
      for (const grandchild of child.namedChildren) {
        this.collectImportSpecifiers(grandchild, specifiers);
      }
    }
  }

  protected buildExportInfo(
    node: SyntaxNode,
    _sourceCode: string
  ): ExportInfo | ExportInfo[] | null {
    // export default <expression>
    const isDefault = this.hasChild(node, 'default');

    // export { foo, bar } [from '...'] and export * [as ns] from '...'
    const named = this.buildNamedExports(node);
    if (named.length > 0) return named;

    // export function/class/const/let/var name
    const declaration = this.findFirstNamedChild(node, [
      'function_declaration',
      'class_declaration',
      'abstract_class_declaration',
      'lexical_declaration',
      'variable_declaration',
    ]);

    if (declaration) {
      const name = this.extractName(declaration);
      if (name) {
        return {
          name,
          location: toSourceLocation(node),
          isDefault,
          source: node.childForFieldName?.('source')?.text.slice(1, -1),
        };
      }
    }

    // export default <name> (no declaration)
    if (isDefault) {
      const value = node.childForFieldName?.('value');
      if (value) {
        return {
          name: value.text,
          location: toSourceLocation(node),
          isDefault: true,
        };
      }
    }

    return null;
  }

  /** Build the ExportInfo for an `export { a, b } [from '...']` statement. */
  /**
   * Every name an export clause or star re-export makes public: each
   * `export { a, b as c }` specifier (under its exported name, with the local
   * one when aliased; `x as default` is x's default export), `export * as ns`
   * as `ns`, and a bare `export *` as `*`.
   */
  private buildNamedExports(node: SyntaxNode): ExportInfo[] {
    const source = node.childForFieldName?.('source')?.text.slice(1, -1);
    const clause = node.namedChildren.find((c) => c.type === 'export_clause');
    if (clause) {
      return clause.namedChildren.filter((spec) => spec.type === 'export_specifier').flatMap<ExportInfo>((spec) => {
        const local = spec.childForFieldName?.('name');
        if (!local) return [];
        const exported = spec.childForFieldName?.('alias')?.text ?? local.text;
        // `export { foo as default }` is foo's default export, as `export default foo` is.
        if (exported === 'default') return [{ name: local.text, location: toSourceLocation(local), isDefault: true, source }];
        return [{
          name: exported,
          location: toSourceLocation(local),
          isDefault: false,
          source,
          ...(exported !== local.text ? { local: local.text } : {}),
        }];
      });
    }
    if (source === undefined) return [];
    const namespace = node.namedChildren.find((c) => c.type === 'namespace_export');
    // `export * as ns` binds the module whole under a new name: local `*`.
    if (namespace) return [{ name: namespace.namedChildren[0]?.text ?? '*', location: toSourceLocation(node), isDefault: false, source, local: '*' }];
    return node.children.some((c) => c.type === '*') ? [{ name: '*', location: toSourceLocation(node), isDefault: false, source }] : [];
  }

  protected buildInterfaceInfo(
    node: SyntaxNode,
    _sourceCode: string
  ): InterfaceInfo | null {
    const name = this.extractName(node);
    if (!name) return null;

    const isExported = this.isNodeExported(node);

    // Extends
    let extendsList: string[] | undefined;
    const extendsClause = node.childForFieldName?.('extends');
    if (extendsClause) {
      extendsList = extendsClause.namedChildren.map((c: SyntaxNode) => c.text);
    }

    // Members
    const body = node.childForFieldName?.('body');
    const members: InterfaceInfo['members'] = body
      ? this.buildInterfaceMembers(body)
      : [];

    return {
      name,
      location: toSourceLocation(node),
      members,
      extends: extendsList,
      isExported,
    };
  }

  /** Build method/property member descriptors from an interface body. */
  private buildInterfaceMembers(body: SyntaxNode): InterfaceInfo['members'] {
    const members: InterfaceInfo['members'] = [];
    for (const member of body.namedChildren) {
      if (member.type === 'method_signature' || member.type === 'property_signature') {
        const memberName = member.childForFieldName?.('name')?.text;
        if (memberName) {
          members.push({
            name: memberName,
            type: member.type === 'method_signature' ? 'method' : 'property',
            location: toSourceLocation(member),
            jsDoc: this.extractDocumentation(member) ?? undefined,
          });
        }
      }
    }
    return members;
  }

  /** Get the enclosing class name for a method. */
  protected getEnclosingClassName(node: SyntaxNode): string | undefined {
    let current = node.parent;
    while (current) {
      if (current.type === 'class_declaration' || current.type === 'abstract_class_declaration') {
        return this.extractName(current) ?? undefined;
      }
      current = current.parent ?? null;
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Public LanguageAdapter surface: parsing, navigation, extraction
// ---------------------------------------------------------------------------

class TsPublicApi extends TsExtraction {
  readonly name = 'typescript';
  /** What the shared readers ask of this language's files (../vocabulary.ts). */
  readonly vocabulary = TS_VOCABULARY;
  readonly ecosystem = NPM_ECOSYSTEM;
  readonly moduleSystem = TS_MODULE_SYSTEM;
  /**
   * A JS/TS config module's export as a static value, never executed.
   * @param filePath - The config file.
   * @param sourceText - Its text.
   * @returns The literal value, or why it could not be reduced to one.
   */
  staticModuleExport(filePath: string, sourceText: string): StaticExtractResult {
    return extractModuleExport(filePath, sourceText);
  }
  /**
   * The entry points package.json declares and the script files it runs.
   * @param projectRoot - The project root.
   * @param corpusFiles - Every file of the tree (absolute).
   * @returns The entry files.
   */
  entryPoints(projectRoot: string, corpusFiles: readonly string[]): { loaded: string[]; manifests: string[] } {
    return tsEntryPoints(projectRoot, corpusFiles);
  }
  readonly formats = ['typescript', 'tsx', 'javascript'] as const;
  readonly fileExtensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];

  supportsFile(filePath: string): boolean {
    return this.fileExtensions.some((ext) => filePath.endsWith(ext));
  }

  getLanguageId(filePath: string): string {
    // The one adapter that spans two language ids: `.js`/`.jsx`/`.mjs`/`.cjs`
    // index as `javascript`, everything else this adapter parses as `typescript`.
    return filePath.endsWith('.js') || filePath.endsWith('.jsx') ||
      filePath.endsWith('.mjs') || filePath.endsWith('.cjs')
      ? 'javascript'
      : 'typescript';
  }

  async parse(filePath: string, content: string): Promise<AST> {
    const isTsx = filePath.endsWith('.tsx') || filePath.endsWith('.jsx');
    const lang = isTsx ? 'tsx' : filePath.endsWith('.go') ? 'go' : 'typescript';

    const tree = await parseWithRecovery(lang, isTsx, content);
    if (!tree) throw new Error(`Failed to parse file: ${filePath}`);

    const ast = astFromParse(tree, content, filePath, lang);
    sourceCodeMap.set(ast, content);
    return ast;
  }

  /**
   * Parse synchronously with the grammar this file's extension selects.
   *
   * @param filePath - The file's path.
   * @param content - The source text.
   * @returns The AST (syntax errors recorded on it), or null when the parser yields no tree.
   */
  parseSync(filePath: string, content: string): AST | null {
    const isTsx = filePath.endsWith('.tsx') || filePath.endsWith('.jsx');
    return parseSyncWithGrammar(isTsx ? 'tsx' : 'typescript', filePath, content);
  }

  findNodes(ast: AST, pattern: NodePattern): ASTNode[] {
    return findMatchingNodes(ast.root, pattern, (n) => this.extractName(getRawNode(n)));
  }

  getParent(node: ASTNode): ASTNode | null {
    return node.parent ?? null;
  }

  /**
   * A parameter of the enclosing function, or a name destructured from one
   * (see {@link tsHandedHandle}).
   *
   * @param identifier - An identifier node.
   * @param _sourceCode - Unused: the syntax tree carries the text.
   * @returns The binding's declared type text, or null when the name is not handed.
   */
  handedHandle(identifier: ASTNode, _sourceCode: string): { typeText: string | null } | null {
    return tsHandedHandle(getRawNode(identifier));
  }

  /**
   * Does the code throw away what this call returns? The call is followed out
   * through `await`, parentheses, type assertions and the calls chained on its
   * result (`db.prepare(sql).bind(x).run()`); a property read on the result
   * (`info.changes`, `(await stmt.run()).meta`) uses it.
   *
   * @param call - A `call_expression` node.
   * @returns True when the call, or its chain, stands as a statement of its own.
   */
  callResultDiscarded(call: ASTNode): boolean {
    let node = getRawNode(call);
    for (let parent = node.parent; parent; parent = node.parent) {
      if (RESULT_PASS_THROUGH.has(parent.type)) {
        node = parent;
        continue;
      }
      const outer = parent.parent;
      const chained = parent.type === 'member_expression' && parent.childForFieldName('object')?.id === node.id
        && outer?.type === 'call_expression' && outer.childForFieldName('function')?.id === parent.id;
      if (!chained || !outer) return parent.type === 'expression_statement';
      node = outer;
    }
    return false;
  }

  getChildren(node: ASTNode): ASTNode[] {
    return node.children ?? [];
  }

  getNodeType(node: ASTNode): string {
    return node.type;
  }

  getNodeText(node: ASTNode, sourceCode: string): string {
    return sourceCode.slice(node.range[0], node.range[1]);
  }

  getNodeName(node: ASTNode): string | null {
    const syntaxNode = getRawNode(node);
    return this.extractName(syntaxNode);
  }

  extractFunctions(ast: AST): FunctionInfo[] {
    const functions: FunctionInfo[] = [];

    this.walk(ast.root, (node) => {
      const syntaxNode = getRawNode(node);
      const type = syntaxNode.type;

      if (
        type === 'function_declaration' ||
        type === 'generator_function_declaration' ||
        type === 'function_expression' ||
        type === 'arrow_function' ||
        type === 'method_definition'
      ) {
        const fn = this.buildFunctionInfo(syntaxNode);
        if (fn) functions.push(fn);
      }
    });

    return functions;
  }

  extractClasses(ast: AST): ClassInfo[] {
    const classes: ClassInfo[] = [];

    this.walk(ast.root, (node) => {
      const syntaxNode = getRawNode(node);
      if (syntaxNode.type === 'class_declaration' || syntaxNode.type === 'abstract_class_declaration') {
        const cls = this.buildClassInfo(syntaxNode);
        if (cls) classes.push(cls);
      }
    });

    return classes;
  }

  extractImports(ast: AST): ImportInfo[] {
    const sourceCode = sourceCodeMap.get(ast) ?? '';
    const imports: ImportInfo[] = [];

    this.walk(ast.root, (node) => {
      const syntaxNode = getRawNode(node);
      if (syntaxNode.type === 'import_statement') {
        const imp = this.buildImportInfo(syntaxNode, sourceCode);
        if (imp) imports.push(imp);
      }
    });

    return imports;
  }

  extractExports(ast: AST): ExportInfo[] {
    const sourceCode = sourceCodeMap.get(ast) ?? '';
    const exports: ExportInfo[] = [];

    this.walk(ast.root, (node) => {
      const syntaxNode = getRawNode(node);
      if (syntaxNode.type === 'export_statement') {
        const ex = this.buildExportInfo(syntaxNode, sourceCode);
        if (Array.isArray(ex)) exports.push(...ex);
        else if (ex) exports.push(ex);
      }
    });

    return exports;
  }
}

// ---------------------------------------------------------------------------
// Node predicates + advanced + optional capabilities
// ---------------------------------------------------------------------------

class TsPredicatesOptional extends TsPublicApi {
  isClass(node: ASTNode): boolean {
    const type = (getRawNode(node)).type;
    return type === 'class_declaration' || type === 'abstract_class_declaration' || type === 'class';
  }

  isFunction(node: ASTNode): boolean {
    return TS_FUNCTION_NODES.has(getRawNode(node).type);
  }

  isMethod(node: ASTNode): boolean {
    return (getRawNode(node)).type === 'method_definition';
  }

  callArguments(call: ASTNode): readonly ASTNode[] {
    if (call.type !== 'call_expression' && call.type !== 'new_expression') return [];
    return listedArguments(this.getChildren(call).find((c) => c.type === 'arguments'));
  }

  /**
   * The loops and iterator callbacks that run a node again for each item,
   * stopping at a callback a concurrency limiter runs.
   *
   * @param node - A node of this file, usually a call.
   * @returns The loops, innermost first.
   */
  repeatingLoops(node: ASTNode): ASTNode[] {
    return tsRepeatingLoops(node);
  }

  /** TypeScript's `this` pseudo-parameter is a type annotation, not an argument. */
  isAmbientParameter(parameter: ParameterInfo): boolean {
    return parameter.name === 'this';
  }

  isStringLiteral(node: ASTNode): boolean {
    const t = node.type;
    return t === 'string' || t === 'template_string';
  }

  /** sonarjs no-duplicate-string counts every position the rule keeps. */
  isCountedLiteralPosition(_literal: ASTNode): boolean {
    return true;
  }

  /** A JSX attribute's string value (`fill="var(--x)"`) is markup, not a code literal. */
  isStringContent(node: ASTNode): boolean {
    return node.type === 'string_fragment';
  }

  localBindingNames(scope: ASTNode): Set<string> {
    return boundNames(scope, TS_BINDING_LISTS, 'identifier');
  }

  isMetadataLiteral(literal: ASTNode): boolean {
    // The converted tree's parent link: tree-sitter's `parent` re-walks from the root.
    return literal.parent?.type === 'jsx_attribute';
  }

  getDocumentation(node: ASTNode): string | null {
    const syntaxNode = getRawNode(node);
    // A function value's doc sits above the declaration that names it
    // (`/** … */ export const f = () => …`), not beside the function itself.
    const declaration = syntaxNode.parent?.type === 'variable_declarator' ? syntaxNode.parent.parent : null;
    return this.extractDocumentation(declaration ?? syntaxNode);
  }

  getComplexity(node: ASTNode): number {
    // ESLint's `complexity`: each function counted on its own.
    return cyclomaticComplexity(getRawNode(node), TS_COMPLEXITY);
  }

  extractInterfaces(ast: AST): InterfaceInfo[] {
    const sourceCode = sourceCodeMap.get(ast) ?? '';
    const interfaces: InterfaceInfo[] = [];

    this.walk(ast.root, (node) => {
      const syntaxNode = getRawNode(node);
      if (syntaxNode.type === 'interface_declaration') {
        const iface = this.buildInterfaceInfo(syntaxNode, sourceCode);
        if (iface) interfaces.push(iface);
      }
    });

    return interfaces;
  }
}

/** TypeScript's answers about names: plain name references and namespace-bound names. */
class TsNameShapes extends withShapes(TsPredicatesOptional, TS_SHAPES) {
  /** @param node - Any node. @returns Whether it is a plain `identifier` name reference. */
  isIdentifier(node: ASTNode): boolean {
    return node.type === 'identifier';
  }

  /** @param node - Any node. @returns Whether it is `this` or `super`. */
  isSelfReference(node: ASTNode): boolean {
    return node.type === 'this' || node.type === 'super';
  }

  namespaceBindings(root: ASTNode): ReadonlySet<string> {
    const names = new Set<string>();
    for (const statement of getRawNode(root).namedChildren) {
      if (statement?.type !== 'import_statement') continue;
      for (const space of statement.descendantsOfType('namespace_import')) {
        const name = space?.namedChildren.find((child) => child?.type === 'identifier');
        if (name) names.add(name.text);
      }
    }
    return names;
  }

  isLoop(node: ASTNode): boolean {
    const type = (getRawNode(node)).type;
    return (
      type === 'for_statement' ||
      type === 'for_in_statement' ||
      type === 'while_statement' ||
      type === 'do_statement'
    );
  }
}

// ---------------------------------------------------------------------------
// Scope + static-value resolution
// ---------------------------------------------------------------------------

class TsScopeStatic extends TsNameShapes {
  /** Determine whether a tree-sitter value node represents a static (compile-time
   *  constant) expression — no variables, function calls, or runtime evaluation. */
  protected isStaticValueNode(node: SyntaxNode | null): boolean {
    if (!node) return false;

    const type = node.type;

    // Literals that are trivially compile-time constants.
    if (type === 'string') return true;
    if (type === 'number') return true;
    if (type === 'true' || type === 'false' || type === 'null' || type === 'undefined') return true;

    // Template strings: static only when they contain no ${…} substitutions.
    if (type === 'template_string') {
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        if (child && child.type === 'template_substitution') return false;
      }
      return true;
    }

    // Array literals are static when every element is a compile-time constant
    // (enables tracing `for (const t of TABLES)` over a static column list).
    if (type === 'array') {
      for (let i = 0; i < node.childCount; i++) {
        const child = node.child(i);
        // Skip punctuation (commas, brackets) — only inspect value children.
        if (child && child.type !== ',' && child.type !== '[' && child.type !== ']') {
          if (!this.isStaticValueNode(child)) return false;
        }
      }
      return true;
    }

    // Type assertions (`[...] as const`, `x as T`, `x satisfies T`) wrap an inner
    // expression without changing its runtime value — unwrap and judge that.
    if (
      type === 'as_expression' ||
      type === 'type_assertion' ||
      type === 'satisfies_expression' ||
      type === 'non_null_expression'
    ) {
      return this.isStaticValueNode(node.namedChild(0));
    }

    // Everything else (identifiers, call expressions, binary expressions,
    // object literals, regexes, etc.) is conservatively treated as non-static.
    return false;
  }

  /** Tree-sitter node types that open a scope boundary for local-constant
   *  resolution. */
  private static readonly SCOPE_TYPES = new Set([
    'function_declaration',
    'arrow_function',
    'function_expression',
    'generator_function_declaration',
    'method_definition',
    'program',
  ]);

  /** Walk the parent chain to find the enclosing function scope node. */
  protected findEnclosingScope(node: ASTNode, ast: AST): ASTNode | null {
    let current: ASTNode | null = node;
    while (current) {
      if (TsScopeStatic.SCOPE_TYPES.has((getRawNode(current)).type)) return current;
      current = current.parent ?? null;
    }

    // Detached node (`wrapRaw` sets parent undefined): the ASTNode parent chain
    // is empty, so walk the raw tree-sitter parent chain to the nearest scope
    // and resolve it back to the *parsed* AST by node id. Without this, a
    // function-local identifier resolves against the whole file and picks a
    // same-named declaration from a different function — e.g. the reassigned
    // `let where` in `listLedgerRuns` shadowing `queryLedgerFindings`' safe
    // `const where`. Correct scope is what makes placeholder/clause-template
    // arrays resolve as the local literal they are.
    let raw = getRawNode(node).parent;
    while (raw) {
      if (TsScopeStatic.SCOPE_TYPES.has(raw.type)) {
        const scopeId = raw.id;
        let found: ASTNode | null = null;
        this.walk(ast.root, (candidate) => {
          if (found) return;
          if (getRawNode(candidate).id === scopeId) found = candidate;
        });
        if (found) return found;
      }
      raw = raw.parent;
    }
    return ast.root; // fallback to file-level
  }

  /** Walk the parent chain from a variable_declarator to find an enclosing
   *  for_of_statement or for_in_statement, if any.  Returns the for-statement
   *  node, or null if the declarator is not a loop variable. */
  protected findEnclosingForStatement(declNode: ASTNode): ASTNode | null {
    const parent = declNode.parent;
    if (!parent) return null;
    const pType = (getRawNode(parent)).type;
    // The declarator's parent is lexical_declaration; the for-statement
    // is the parent of that.
    if (pType === 'lexical_declaration' || pType === 'variable_declaration') {
      const grandparent = parent.parent;
      if (!grandparent) return null;
      const gpType = (getRawNode(grandparent)).type;
      if (gpType === 'for_in_statement') {
        return grandparent;
      }
    }
    return null;
  }

  /** Function-like node types: each opens a scope for its parameters and its
   *  hoisted `var` declarations. */
  private static readonly FUNCTION_SCOPE_TYPES = new Set([
    'function_declaration',
    'function_expression',
    'function',
    'generator_function_declaration',
    'generator_function',
    'arrow_function',
    'method_definition',
  ]);

  /**
   * The binding of `name` that the use `use` reads — lexical scoping. Walks the
   * use's ancestors outward and, at each, looks only at the bindings that node
   * itself declares: a block's `let`/`const` (and function/class declarations),
   * a `for` head, a `for…in`/`for…of` loop variable, a catch parameter, a
   * function's parameters and hoisted `var`s. The innermost such binding is the
   * one read; a same-named declaration in a sibling function or an inner block
   * the use is not in is never seen.
   *
   * - `declarator`: a `variable_declarator` whose name is the bare identifier —
   *   its initializer is the value (the parsed-AST node);
   * - `loop`: the `for…in`/`for…of` statement whose loop variable binds it;
   * - `opaque`: a binding whose value the lookup cannot read — a parameter, a
   *   destructuring pattern, a catch parameter, a function or class name.
   *
   * Null when nothing in the file binds it (an import, a global): the caller
   * decides what an unbound name means.
   */
  protected findVisibleBinding(
    use: SyntaxNode,
    name: string,
    ast: AST,
  ):
    | { kind: 'declarator'; node: ASTNode }
    | { kind: 'loop'; forStatement: SyntaxNode }
    | { kind: 'opaque' }
    | null {
    for (let scope = use.parent; scope; scope = scope.parent) {
      const found = this.bindingDeclaredBy(scope, name);
      if (!found) continue;
      if (found.kind === 'declarator') {
        return { kind: 'declarator', node: this.parsedNodeFor(found.raw, ast) };
      }
      if (found.kind === 'loop') return { kind: 'loop', forStatement: scope };
      return { kind: 'opaque' };
    }
    return null;
  }

  /** The variable_declarator {@link findVisibleBinding} resolves `name` to at
   *  `use`, or null when the visible binding is not a readable declarator (or
   *  there is none in the file). */
  protected findVisibleDeclaration(use: SyntaxNode, name: string, ast: AST): ASTNode | null {
    const binding = this.findVisibleBinding(use, name, ast);
    return binding?.kind === 'declarator' ? binding.node : null;
  }

  /**
   * A loop's or iterator call's shape: a `for…of`/`for…in` or iterator call
   * over an array fixed in the source (`[a, b]`, or a `const` bound to one)
   * walks a literal, as does a `for` whose counter starts at and is compared
   * with number literals; a `for` stepping `i += size` (anything but 1) walks a batch;
   * any other `for…of`/`for…in`, iterator call, and a `for` with a condition
   * walk data; `while`, `do…while` and `for (;;)` walk nothing.
   *
   * @param node A loop statement or an iterator call.
   * @returns The loop's shape.
   */
  describeLoop(node: ASTNode): LoopShape {
    const n = getRawNode(node);
    const body = n.childForFieldName('body');
    const last = body?.type === 'statement_block' ? body.namedChildren.filter((c) => c && c.type !== 'comment').at(-1) : body;
    const endsInExit = last?.type === 'return_statement' || last?.type === 'break_statement' || last?.type === 'throw_statement';
    const writes = tsWrittenNames(n);
    const binds = tsLoopBinds(n);
    const drainsPages = body?.type === 'statement_block' && tsDrainsPages(body);
    const waitsEachPass = body?.type === 'statement_block' && tsWaitsEachPass(body);
    switch (n.type) {
      case 'for_in_statement':
        return { walks: this.isSourceFixedArray(n.childForFieldName('right')) ? 'literal' : 'data', endsInExit, writes, binds, waitsEachPass };
      case 'for_statement': {
        const condition = n.childForFieldName('condition');
        if (condition?.type === 'empty_statement') return { walks: 'none', endsInExit, writes, binds, drainsPages, waitsEachPass };
        if (countedBySource(n)) return { walks: 'literal', endsInExit, writes, binds, waitsEachPass };
        return { walks: stepsByBatch(n.childForFieldName('increment')) ? 'batch' : 'data', endsInExit, writes, binds, waitsEachPass };
      }
      case 'while_statement':
      case 'do_statement':
        return { walks: 'none', endsInExit, writes, binds, drainsPages, waitsEachPass };
      case 'call_expression': {
        const callee = n.childForFieldName('function');
        const overLiteral = callee?.type === 'member_expression' && this.isSourceFixedArray(callee.childForFieldName('object'));
        return { walks: overLiteral ? 'literal' : 'data', endsInExit: false, writes, binds };
      }
      default:
        return NOT_A_LOOP;
    }
  }

  /**
   * Whether a value is an array fixed in the source: an array literal, or a
   * `const` bound to one (through `as const` / `satisfies`) whose contents the
   * file never writes. False for anything read from data.
   */
  private isSourceFixedArray(node: SyntaxNode | null, depth = 0): boolean {
    let value = node;
    while (value && TS_VALUE_WRAPPERS.has(value.type)) value = value.namedChild(0);
    if (!value || depth > 3) return false;
    // `[...rows]` spreads data into the literal: only written-out items are fixed.
    if (value.type === 'array') return value.namedChildren.every((item) => item?.type !== 'spread_element');
    if (value.type !== 'identifier') return false;
    for (let scope = value.parent; scope; scope = scope.parent) {
      const found = this.bindingDeclaredBy(scope, value.text);
      if (!found) continue;
      if (found.kind !== 'declarator' || found.raw.parent?.firstChild?.type !== 'const') return false;
      if (!this.isSourceFixedArray(found.raw.childForFieldName('value'), depth + 1)) return false;
      let root = value;
      while (root.parent) root = root.parent;
      return contentWrites(root, value.text)?.length === 0;
    }
    return false;
  }

  /** The binding of `name` the scope node `scope` itself declares, if any. */
  private bindingDeclaredBy(
    scope: SyntaxNode,
    name: string,
  ): { kind: 'declarator'; raw: SyntaxNode } | { kind: 'loop' } | { kind: 'opaque' } | null {
    const t = scope.type;
    if (TsScopeStatic.FUNCTION_SCOPE_TYPES.has(t)) {
      const params = scope.childForFieldName('parameters') ?? scope.childForFieldName('parameter');
      if (params && this.patternBinds(params, name)) return { kind: 'opaque' };
      const body = scope.childForFieldName('body');
      return body ? this.hoistedVarBinding(body, name) : null;
    }
    switch (t) {
      case 'program':
        return this.statementsBinding(scope.namedChildren, name) ?? this.hoistedVarBinding(scope, name);
      case 'statement_block':
      case 'class_static_block':
        return this.statementsBinding(scope.namedChildren, name);
      case 'switch_body':
        // Every case shares the switch body's scope.
        return this.statementsBinding(scope.namedChildren.flatMap((c) => c.namedChildren), name);
      case 'for_statement': {
        const init = scope.childForFieldName('initializer');
        return init ? this.statementsBinding([init], name) : null;
      }
      case 'for_in_statement': {
        const left = scope.childForFieldName('left');
        return left && this.patternBinds(left, name) ? { kind: 'loop' } : null;
      }
      case 'catch_clause': {
        const param = scope.childForFieldName('parameter');
        return param && this.patternBinds(param, name) ? { kind: 'opaque' } : null;
      }
      default:
        return null;
    }
  }

  /** The binding of `name` among a scope's own statements: a `let`/`const`/`var`
   *  declarator, or a function/class declaration's name. */
  private statementsBinding(
    statements: readonly SyntaxNode[],
    name: string,
  ): { kind: 'declarator'; raw: SyntaxNode } | { kind: 'opaque' } | null {
    for (const raw of statements) {
      const stmt = raw.type === 'export_statement' ? raw.childForFieldName('declaration') : raw;
      if (!stmt) continue;
      if (stmt.type === 'lexical_declaration' || stmt.type === 'variable_declaration') {
        const found = this.declaratorBinding(stmt, name);
        if (found) return found;
      } else if (
        stmt.type === 'function_declaration' ||
        stmt.type === 'generator_function_declaration' ||
        stmt.type === 'class_declaration'
      ) {
        if (stmt.childForFieldName('name')?.text === name) return { kind: 'opaque' };
      }
    }
    return null;
  }

  /** The declarator of `declaration` (a lexical/variable declaration) binding
   *  `name`: readable when its name is the bare identifier, opaque when a
   *  destructuring pattern binds it. */
  private declaratorBinding(
    declaration: SyntaxNode,
    name: string,
  ): { kind: 'declarator'; raw: SyntaxNode } | { kind: 'opaque' } | null {
    for (const declarator of declaration.namedChildren) {
      if (declarator.type !== 'variable_declarator') continue;
      const nameNode = declarator.childForFieldName('name');
      if (!nameNode) continue;
      if (nameNode.type === 'identifier') {
        if (nameNode.text === name) return { kind: 'declarator', raw: declarator };
      } else if (this.patternBinds(nameNode, name)) {
        return { kind: 'opaque' };
      }
    }
    return null;
  }

  /** A `var` declarator of `name` anywhere under `root`, nested functions
   *  excluded — `var` is hoisted to the function (or program) scope. */
  private hoistedVarBinding(
    root: SyntaxNode,
    name: string,
  ): { kind: 'declarator'; raw: SyntaxNode } | { kind: 'opaque' } | null {
    for (const child of root.namedChildren) {
      if (TsScopeStatic.FUNCTION_SCOPE_TYPES.has(child.type) || child.type === 'class_declaration' || child.type === 'class') continue;
      if (child.type === 'variable_declaration') {
        const found = this.declaratorBinding(child, name);
        if (found) return found;
      }
      const nested = this.hoistedVarBinding(child, name);
      if (nested) return nested;
    }
    return null;
  }

  /** True when the binding pattern `node` (an identifier, an object/array
   *  pattern, a parameter list, a rest/default pattern) binds `name`. A
   *  property key, a default value and a type annotation bind nothing. */
  private patternBinds(node: SyntaxNode, name: string): boolean {
    switch (node.type) {
      case 'identifier':
      case 'shorthand_property_identifier_pattern':
        return node.text === name;
      case 'required_parameter':
      case 'optional_parameter': {
        const pattern = node.childForFieldName('pattern');
        return !!pattern && this.patternBinds(pattern, name);
      }
      case 'pair_pattern': {
        const value = node.childForFieldName('value');
        return !!value && this.patternBinds(value, name);
      }
      case 'assignment_pattern':
      case 'object_assignment_pattern': {
        const left = node.childForFieldName('left');
        return !!left && this.patternBinds(left, name);
      }
      case 'formal_parameters':
      case 'object_pattern':
      case 'array_pattern':
      case 'rest_pattern':
        return node.namedChildren.some((c) => this.patternBinds(c, name));
      default:
        return false;
    }
  }

  /** The parsed-AST node backed by the tree-sitter node `raw` (found by node
   *  id), so a caller keeps its parent chain; a detached wrapper when the
   *  parsed tree does not hold it. */
  private parsedNodeFor(raw: SyntaxNode, ast: AST): ASTNode {
    let byRawId = PARSED_BY_RAW_ID.get(ast.root);
    if (!byRawId) {
      const built = new Map<number, ASTNode>();
      this.walk(ast.root, (candidate) => {
        const id = getRawNode(candidate).id;
        // The first node a walk meets for an id, as the old first-match scan returned.
        if (!built.has(id)) built.set(id, candidate);
      });
      byRawId = built;
      PARSED_BY_RAW_ID.set(ast.root, byRawId);
    }
    return byRawId.get(raw.id) ?? (this.wrapRaw(raw) as ASTNode);
  }

  /** Resolve an identifier to an imported symbol.  Handles named imports
   *  (`import { FOO } from …`) and default imports (`import FOO from …`).
   *  Imported symbols are compile-time constants — they are resolved at link
   *  time, not at runtime, so user input cannot reach them through import
   *  bindings (ES module bindings are immutable and live-read-only). */
  protected resolveImportConstant(name: string, ast: AST): ResolvedConstant | null {
    const results: Array<{ isStatic: true; declLine: number }> = [];
    this.walk(ast.root, (astNode) => {
      // Early exit — first match wins.
      if (results.length > 0) return;

      const raw = getRawNode(astNode);
      const type = raw.type;

      if (type === 'import_specifier') {
        // named import: import { X } from …  or  import { X as Y } from …
        const nameNode = raw.childForFieldName('name');
        const aliasNode = raw.childForFieldName('alias');
        const resolvedName = aliasNode?.text ?? nameNode?.text;
        if (resolvedName === name) {
          results.push({ isStatic: true, declLine: astNode.location.start.line });
        }
      } else if (type === 'import' && astNode.parent?.type === 'import_clause') {
        // default import: import X from … — the 'import' node is a child of
        // 'import_clause', and its text is the local binding name.
        if (raw.text === name) {
          results.push({ isStatic: true, declLine: astNode.location.start.line });
        }
      }
    });

    if (results.length === 0) return null;

    const r = results[0];
    return {
      initText: '__imported_constant__',
      isStatic: true,
      declLine: r.declLine,
    };
  }

  /** Check if identifier targetName is reassigned in scope after declLine.
   *  Handles both plain assignment (`x = …`) and augmented assignment
   *  (`x += …`, `x -= …`, etc.) — the latter accumulates into a string the
   *  same way `x = x + …` does, so a variable built up with `+=` is just as
   *  runtime-dependent as one reassigned with `=`. */
  protected hasReassignment(scopeRoot: ASTNode, targetName: string, declLine: number): boolean {
    let found = false;
    this.walk(scopeRoot, (astNode) => {
      if (found) return;
      const t = (getRawNode(astNode)).type;
      if (t === 'assignment_expression' || t === 'augmented_assignment_expression') {
        if (astNode.location.start.line < declLine) return;
        const raw = getRawNode(astNode);
        const left = raw.childForFieldName('left');
        if (left && left.type === 'identifier' && left.text === targetName) {
          found = true;
        }
      }
    });
    return found;
  }

  /** Find a function declaration (named or arrow-assigned) by name in the file. */
  protected findFunctionDeclaration(name: string, ast: AST): ASTNode | null {
    let result: ASTNode | null = null;
    this.walk(ast.root, (node) => {
      if (result) return;
      const raw = getRawNode(node);
      const t = raw.type;
      if (t === 'function_declaration' || t === 'generator_function_declaration') {
        const nameNode = raw.childForFieldName('name');
        if (nameNode && nameNode.text === name) result = node;
      } else if (t === 'variable_declarator') {
        const nameNode = raw.childForFieldName('name');
        const valueNode = raw.childForFieldName('value');
        if (nameNode && nameNode.type === 'identifier' && nameNode.text === name
            && valueNode && ['arrow_function', 'function_expression', 'function'].includes(valueNode.type)) {
          result = this.wrapRaw(valueNode);
        }
      }
    });
    return result;
  }

  /** Extract a function's name (named functions and arrow-function assignments). */
  protected getFunctionName(node: ASTNode): string | null {
    const raw = getRawNode(node);
    const t = raw.type;
    if (t === 'function_declaration' || t === 'generator_function_declaration'
        || t === 'function_expression' || t === 'method_definition') {
      const nameNode = raw.childForFieldName('name');
      if (nameNode && nameNode.text) return nameNode.text;
    }
    if (t === 'arrow_function') {
      const parent = node.parent;
      if (parent) {
        const pRaw = getRawNode(parent);
        if (pRaw.type === 'variable_declarator') {
          const nameNode = pRaw.childForFieldName('name');
          if (nameNode && nameNode.type === 'identifier') return nameNode.text;
        }
      }
    }
    return null;
  }

  /** Find all call sites of a named function in the file. */
  protected findCallSites(fnName: string, ast: AST): ASTNode[] {
    const sites: ASTNode[] = [];
    this.walk(ast.root, (node) => {
      const raw = getRawNode(node);
      if (raw.type !== 'call_expression') return;
      const fn = raw.childForFieldName('function');
      if (fn && fn.type === 'identifier' && fn.text === fnName) sites.push(node);
    });
    return sites;
  }
}

// ---------------------------------------------------------------------------
// Dynamic string construction + local-constant resolution
// ---------------------------------------------------------------------------

class TsDynamicStringConstruction extends TsScopeStatic {
  /**
   * Returns true when the node is a dynamically-constructed string in TS/JS:
   * - template_string with template_substitution children
   * - binary_expression with + operator (string concatenation)
   * - call_expression with .concat() method
   *   String-like identifiers and plain string literals are never dynamic.
   */
  isDynamicStringConstruction(node: ASTNode): boolean {
    const type = (getRawNode(node)).type;

    if (type === 'template_string') {
      // template_string is dynamic only if it has template_substitution children
      for (const child of node.children ?? []) {
        if ((getRawNode(child)).type === 'template_substitution') {
          return true;
        }
      }
      return false;
    }

    if (type === 'binary_expression') {
      // String concatenation is a `+` binary expression with a string operand.
      // Other binary operators (`??`, `||`, `&&`, comparisons, arithmetic) are
      // NOT string construction — a nullish-coalescing default
      // (`projectPath ?? '__global__'`) is a value expression, not an
      // SQL-fragment concatenation, and treating it as one makes a fully
      // parameterized `.get(query, ...binds)` read as raw interpolation.
      const children = node.children ?? [];
      if (!children.some((c) => (getRawNode(c)).type === '+')) return false;
      return children.some((c) => (getRawNode(c)).type === 'string');
    }

    if (type === 'call_expression') {
      // Check for .concat() calls
      const text = (getRawNode(node)).text;
      if (text.includes('.concat(') || text.includes('?.concat(')) return true;

      // A tagged template (`sql`…``) carries its template string as a DIRECT
      // child — the `arguments` field *is* the template, with no `arguments`
      // node — so the argument recursion below never sees it. Recurse into it
      // here: a tagged template is dynamic exactly when its template has a
      // `${…}` substitution.
      const tagged = this.taggedTemplateChild(node);
      if (tagged && this.isDynamicStringConstruction(tagged)) return true;

      // Recurse into arguments: query(binaryExpression) where the argument
      // itself is a dynamic string construction.
      for (const arg of this.callArguments(node)) {
        if (this.isDynamicStringConstruction(arg)) return true;
      }
      return false;
    }

    return false;
  }

  /**
   * Extracts dynamic sub-parts from a string construction node.
   * Returns template_substitution text for template literals,
   * non-string-literal operands for binary expressions,
   * and non-literal arguments for concat calls.
   */
  getDynamicParts(node: ASTNode, sourceCode: string): DynamicPart[] {
    const type = (getRawNode(node)).type;
    if (type === 'call_expression') {
      // A tagged template (`sql`…``): the template string is a direct child, so
      // its `${…}` substitutions are the dynamic parts (no `arguments` node).
      const tagged = this.taggedTemplateChild(node);
      if (tagged) return this.getTemplateStringParts(tagged, sourceCode);
      const nested = this.getNestedDynamicCallParts(node, sourceCode);
      if (nested) return nested;
      return this.getCallArgParts(node);
    }
    if (type === 'template_string') return this.getTemplateStringParts(node, sourceCode);
    if (type === 'binary_expression') return this.getBinaryExpressionParts(node, sourceCode);
    return [];
  }

  /** The tagged template's `template_string` when this call_expression is a
   *  tagged template (`sql`…``) — i.e. the template is a DIRECT child (the
   *  `arguments` field is the template, no `arguments` node). Null for a normal
   *  call (`foo(`…`)`), whose template sits under an `arguments` node. */
  private taggedTemplateChild(node: ASTNode): ASTNode | null {
    for (const child of node.children ?? []) {
      if ((getRawNode(child)).type === 'template_string') return child;
    }
    return null;
  }

  /** For a non-`.concat()` call, recurse into the first argument that is itself
   *  a dynamic string construction; null when there is none (or it's .concat). */
  private getNestedDynamicCallParts(node: ASTNode, sourceCode: string): DynamicPart[] | null {
    const text = (getRawNode(node)).text;
    if (text.includes('.concat(') || text.includes('?.concat(')) return null;
    for (const arg of this.callArguments(node)) {
      if (this.isDynamicStringConstruction(arg)) {
        return this.getDynamicParts(arg, sourceCode);
      }
    }
    return null;
  }

  /** `.concat()` (or a call with no nested dynamic arg): every argument is dynamic. */
  private getCallArgParts(node: ASTNode): DynamicPart[] {
    return this.callArguments(node).map((arg) => {
      const text = (getRawNode(arg)).text.trim();
      return { text, isIdentifier: /^[$\p{L}_][\p{L}\p{N}_$]*$/u.test(text), node: arg };
    });
  }

  /** Dynamic parts from a template string's `${…}` substitutions. */
  private getTemplateStringParts(node: ASTNode, sourceCode: string): DynamicPart[] {
    const parts: DynamicPart[] = [];
    for (const child of node.children ?? []) {
      if ((getRawNode(child)).type !== 'template_substitution') continue;
      const text = sourceCode.slice(child.range[0], child.range[1]);
      // Strip the ${ } wrapper to get the inner identifier/expression.
      const inner = text.startsWith('${') ? text.slice(2, -1).trim() : text;
      const isId = /^[$\p{L}_][\p{L}\p{N}_$]*$/u.test(inner);
      // The expression inside ${…} is the single named child; attach it for
      // isSafeInterpolation() cross-function safety checks.
      let exprNode: ASTNode | undefined;
      for (const subChild of child.children ?? []) {
        if ((getRawNode(subChild)).type !== 'template_substitution') {
          exprNode = subChild;
          break;
        }
      }
      parts.push({ text: inner, isIdentifier: isId, node: exprNode ?? child });
    }
    return parts;
  }

  /** Dynamic parts from a `+`-concatenation of strings and expressions. */
  private getBinaryExpressionParts(node: ASTNode, sourceCode: string): DynamicPart[] {
    const parts: DynamicPart[] = [];
    for (const child of node.children ?? []) {
      const childType = (getRawNode(child)).type;
      if (childType === 'string' || childType === '+' || childType === 'template_string') continue;
      const text = sourceCode.slice(child.range[0], child.range[1]);
      const isId = /^[$\p{L}_][\p{L}\p{N}_$]*$/u.test(text.trim());
      parts.push({ text: text.trim(), isIdentifier: isId, node: child });
    }
    return parts;
  }
}

class TsConstantResolution extends TsDynamicStringConstruction {
  /** While {@link TsSafetyAnalysis.siblingConstantDependencies} runs: the
   *  tokens of the imported guards a value was taken to pass (see
   *  `findGuardLine`). Null otherwise, when no imported guard counts. */
  protected importedGuards: string[] | null = null;

  /**
   * Resolves a local const/let/var declaration for an identifier node.
   * Searches within the enclosing function scope for the declaration site.
   * Returns null when the identifier is a parameter, complex expression,
   * or cannot be statically resolved.
   */
  resolveLocalConstant(identifierNode: ASTNode, ast: AST, sourceCode: string): ResolvedConstant | null {
    const idName = sourceCode.slice(identifierNode.range[0], identifierNode.range[1]).trim();
    if (!idName) return null;

    // Enclosing function/file scope, falling back to the module scope for
    // module-level constants.
    const enclosing = this.findEnclosingScope(identifierNode, ast);
    const scopeRoot = enclosing ?? ast.root;
    const scope: ScopeContext = { scopeRoot, enclosing, ast };

    const resolved = this.resolveDeclarationOrConstant(identifierNode, idName, sourceCode, scope);
    if (resolved.constant) return resolved.constant;
    const declNode = resolved.declNode;
    if (!declNode) return null;

    return this.resolveFromDeclaration(declNode, idName, sourceCode, scope);
  }

  /** Determine static-ness and init text from a resolved declaration node.
   *
   *  "Static" means the value is a compile-time constant that is never
   *  reassigned.  String literals and substitution-free template strings are
   *  constants regardless of `?` placeholders — SQL fragment constants (WHERE
   *  clauses, column lists) are as static as parameterised query strings.
   *
   *  The value is extracted from the AST rather than regex so that multiline
   *  declarations survive (`.` doesn't match `\n`). */
  private resolveFromDeclaration(
    declNode: ASTNode,
    idName: string,
    sourceCode: string,
    scope: ScopeContext,
  ): ResolvedConstant {
    const { scopeRoot, enclosing, ast } = scope;
    const raw = getRawNode(declNode);
    const valueNode = raw.childForFieldName('value');
    const declLine = declNode.location.start.line;
    const reassigned = this.hasReassignment(scopeRoot, idName, declLine);

    let isStatic = !reassigned && this.isStaticValueNode(valueNode);

    // For-of / for-in loop variables: the declarator has no `value` field
    // (the iterable is on the for-statement's `right` child).  Trace the
    // iterable to see if all possible loop values are known constants.
    if (!isStatic && !valueNode && this.traceForOfLoopVariable(declNode, scopeRoot, enclosing, ast)) {
      isStatic = true;
    }

    // Value is a simple identifier (e.g. `table` ← `tables`): trace through to
    // the linked declaration (handles `for (const table of TABLES)` where the
    // iterable is a compile-time constant array).
    if (!isStatic && valueNode?.type === 'identifier' && this.traceLinkedIdentifier(valueNode, idName, scope)) {
      isStatic = true;
    }

    const initText = this.extractInitText(valueNode, declNode, sourceCode);
    return { initText, isStatic, declLine };
  }

  /** Resolve `idName` to the binding its use reads ({@link findVisibleBinding}):
   *  a declaration node, a `for…in`/`for…of` loop variable traced through its
   *  iterable, or — when nothing in the file binds the name — an imported
   *  constant. A binding whose value cannot be read (a parameter, a
   *  destructuring pattern) resolves to nothing, even when a same-named
   *  declaration exists elsewhere in the file. */
  private resolveDeclarationOrConstant(
    identifierNode: ASTNode,
    idName: string,
    sourceCode: string,
    scope: ScopeContext,
  ): { declNode: ASTNode | null; constant: ResolvedConstant | null } {
    const { ast } = scope;
    const binding = this.findVisibleBinding(getRawNode(identifierNode), idName, ast);
    if (binding?.kind === 'declarator') return { declNode: binding.node, constant: null };
    // tree-sitter-typescript (v0.x) parses both "for…in" and "for…of" as
    // `for_in_statement`; the loop variable is a bare identifier child.
    if (binding?.kind === 'loop') {
      return { declNode: null, constant: this.traceForInLoopVariable(binding.forStatement, identifierNode, idName, sourceCode, scope) };
    }
    if (binding) return { declNode: null, constant: null };

    // Not bound in the file — imported symbols are compile-time constants
    // resolved at link time, not runtime, so user input cannot reach them via
    // import bindings.
    return { declNode: null, constant: this.resolveImportConstant(idName, ast) };
  }

  /** The declaration `name` resolves to at the use `use` (lexical scoping,
   *  {@link findVisibleDeclaration}). */
  protected resolveDeclaration(use: SyntaxNode, ast: AST, name: string): ASTNode | null {
    return this.findVisibleDeclaration(use, name, ast);
  }

  /** Trace a `for…in`/`for…of` loop variable whose identifier appears directly
   *  under a `for_in_statement` `left` child.  tree-sitter-typescript (v0.x)
   *  parses both loop forms as `for_in_statement`; the loop variable is a bare
   *  `identifier` child — NOT wrapped in `variable_declarator` /
   *  `lexical_declaration`.  `forStatement` is the loop whose variable binds the
   *  use ({@link findVisibleBinding}); trace through its iterable to determine
   *  static-ness.
   *    const TABLES = ["a", "b"];
   *    for (const table of TABLES) { … `${table}` … }
   */
  protected traceForInLoopVariable(
    forStatement: SyntaxNode,
    identifierNode: ASTNode,
    idName: string,
    sourceCode: string,
    scope: ScopeContext,
  ): ResolvedConstant | null {
    const { scopeRoot, enclosing, ast } = scope;
    const left = forStatement.childForFieldName('left');
    const right = forStatement.childForFieldName('right');
    // Bare loop variable: `for (const t of TABLES)`.
    const isBare = left && left.type === 'identifier' && left.text === idName;
    // Destructured loop variable: `for (const [a, b] of TUPLES)`. Every
    // destructured binding is a compile-time constant when the iterable is a
    // static array literal (all elements static ⇒ all tuple positions static).
    const isDestructured = left && left.type === 'array_pattern'
      && (left.namedChildren ?? []).some((c: SyntaxNode) => c.type === 'identifier' && c.text === idName);
    if (isBare || isDestructured) {
      if (right && right.type === 'identifier') {
        const iterName = right.text;
        const iterDecl = this.resolveDeclaration(right, ast, iterName);
        if (iterDecl) {
          const iterRaw = getRawNode(iterDecl);
          const iterValue = iterRaw.childForFieldName('value');
          const iterLine = iterDecl.location.start.line;
          const iterReassigned = this.hasReassignment(scopeRoot, iterName, iterLine)
            || (enclosing && enclosing !== ast.root ? this.hasReassignment(ast.root, iterName, iterLine) : false);
          if (!iterReassigned && this.isStaticValueNode(iterValue)) {
            const initText = iterValue ? sourceCode.slice(iterValue.startIndex, iterValue.endIndex).trim() : '';
            return { initText, isStatic: true, declLine: iterDecl.location.start.line };
          }
        }
      } else if (right && this.isStaticValueNode(right)) {
        // Inline literal iterable: `for (const t of ['a', 'b'])`.  Every
        // possible loop value is a compile-time constant, so the loop
        // variable can never carry attacker data into a `${…}` substitution.
        const initText = sourceCode.slice(right.startIndex, right.endIndex).trim();
        return { initText, isStatic: true, declLine: identifierNode.location.start.line };
      }
    }
    return null;
  }

  /** Trace a for-of / for-in loop variable whose declarator has no `value` field
   *  (the iterable is on the for-statement's `right` child).  Returns true when
   *  all possible loop values are known compile-time constants. */
  protected traceForOfLoopVariable(
    declNode: ASTNode,
    scopeRoot: ASTNode,
    enclosing: ASTNode | null,
    ast: AST,
  ): boolean {
    const forParent = this.findEnclosingForStatement(declNode);
    if (!forParent) return false;
    const forRaw = getRawNode(forParent);
    const iterable = forRaw.childForFieldName('right');
    if (!iterable || iterable.type !== 'identifier') return false;
    const iterName = iterable.text;
    const iterDecl = this.resolveDeclaration(iterable, ast, iterName);
    if (!iterDecl) return false;
    const iterRaw = getRawNode(iterDecl);
    const iterValue = iterRaw.childForFieldName('value');
    const iterLine = iterDecl.location.start.line;
    const iterReassigned = this.hasReassignment(scopeRoot, iterName, iterLine)
      || (enclosing && enclosing !== ast.root ? this.hasReassignment(ast.root, iterName, iterLine) : false);
    return !iterReassigned && this.isStaticValueNode(iterValue);
  }

  /** Trace an identifier value (e.g. `table` ← `tables`) to its linked
   *  declaration.  Returns true when the linked initializer is a static
   *  constant and is never reassigned. */
  protected traceLinkedIdentifier(
    valueNode: SyntaxNode,
    idName: string,
    scope: ScopeContext,
  ): boolean {
    const { scopeRoot, enclosing, ast } = scope;
    const linkedName = valueNode.text;
    if (!linkedName || linkedName === idName) return false;
    const linkedDecl = this.resolveDeclaration(valueNode, ast, linkedName);
    if (!linkedDecl) return false;
    const linkedRaw = getRawNode(linkedDecl);
    const linkedValue = linkedRaw.childForFieldName('value');
    const linkedLine = linkedDecl.location.start.line;
    const linkedReassigned = this.hasReassignment(scopeRoot, linkedName, linkedLine)
      || (enclosing && enclosing !== ast.root ? this.hasReassignment(ast.root, linkedName, linkedLine) : false);
    return !linkedReassigned && this.isStaticValueNode(linkedValue);
  }

  /** Extract the initializer text from a declaration: the value node when
   *  present, otherwise a regex fallback over the full declaration text. */
  protected extractInitText(
    valueNode: SyntaxNode | null,
    declNode: ASTNode,
    sourceCode: string,
  ): string {
    if (valueNode) {
      return sourceCode.slice(valueNode.startIndex, valueNode.endIndex).trim();
    }
    // No initializer node — try regex as a last resort.
    const declText = sourceCode.slice(declNode.range[0], declNode.range[1]);
    const declMatch = declText.match(
      /^(?:const|let|var)\s+(\w+)\s*=\s*(.+?);?\s*$|^(\w+)\s*=\s*(.+?);?\s*$/s,
    );
    return declMatch
      ? (declMatch[2] ?? declMatch[4]).replace(/;\s*$/, '').trim()
      : '';
  }

  /** Walk `scopeRoot` for the first call, before the use at `idRaw`, that
   *  checks its first argument (which `firstArgMatches` accepts) is
   *  identifier text, and return that call's line, or -1. A function the file
   *  declares is read (`validatesArgument`); its name plays no part. An
   *  imported one cannot be read here: it counts only while
   *  `importedGuards` collects, which records the imported calls made on the
   *  value as one token for stage 3 to settle against the exporting module
   *  (src/languages/typescript/importedGuards.ts). Returns the FIRST guard's line — the
   *  reassignment check in `isGuardValidatedLocal` depends on that. */
  protected findGuardLine(
    scopeRoot: ASTNode,
    idRaw: SyntaxNode,
    firstArgMatches: (first: SyntaxNode) => boolean,
  ): number {
    let guardLine = -1;
    let importedLine = -1;
    const imported: ImportedGuardCall[] = [];
    this.walk(scopeRoot, (node) => {
      if (guardLine !== -1) return;
      const raw = getRawNode(node);
      if (raw.type !== 'call_expression' || raw.startIndex >= idRaw.startIndex) return;
      const fn = raw.childForFieldName('function');
      const argsNode = raw.childForFieldName('arguments');
      const first = argsNode?.namedChildren[0] ?? null;
      if (!fn || !first || !firstArgMatches(first)) return;
      const line = node.location.start.line;
      const local = fn.type === 'identifier' ? fileFunction(raw, fn.text) : null;
      if (local) {
        if (validatesArgument(local, 0)) guardLine = line;
        return;
      }
      const from = importedCallee(fn);
      if (from && this.importedGuards) {
        imported.push([from.specifier, from.name, 0]);
        if (importedLine === -1) importedLine = line;
      }
    });
    if (guardLine !== -1) return guardLine;
    if (importedLine !== -1) this.importedGuards!.push(tsGuardToken(imported));
    return importedLine;
  }

  /** Find the first `if (!/regex/.test(x)) throw` (or the `=== false` /
   *  `!== true` variants) among the top-level statements of `scopeRoot`'s
   *  body that validates `idText` against a literal regex whitelist and
   *  precedes the use at `idRaw`; return that statement's line, or -1. A check
   *  nested in another statement may not run, so it proves nothing.  The negative-test-then-throw is the inline
   *  analogue of a `validateX(x)` guard call: execution past the throw proves
   *  `x` matched the whitelist, so `x` cannot carry attacker data into a
   *  `${…}` substitution.  This is exactly what `findGuardLine` misses — it
   *  only recognises guard *calls*, not a bare `!/regex/.test(x)` throw. */
  protected findRegexValidationThrowLine(
    scopeRoot: ASTNode,
    idRaw: SyntaxNode,
    idText: string,
  ): number {
    let line = -1;
    const scopeRaw = getRawNode(scopeRoot);
    const body = scopeRaw.type === 'program' ? scopeRaw : scopeRaw.childForFieldName('body');
    if (!body) return -1;
    this.walk(scopeRoot, (node) => {
      if (line !== -1) return;
      const raw = getRawNode(node);
      if (raw.type !== 'if_statement' || raw.parent?.id !== body.id) return;
      if (raw.startIndex >= idRaw.startIndex) return;
      if (!this.isRegexWhitelistThrow(raw, idText)) return;
      line = node.location.start.line;
    });
    return line;
  }

  /** True when `ifRaw` is a validating guard: its consequence leaves (it
   *  throws, or ends in `return`), and its condition is `!re.test(x)` (or
   *  `re.test(x) === false` / `re.test(x) !== true`) where `re` is a regex
   *  literal, or a constant holding one, that admits only identifier text
   *  (`admitsOnlyIdentifierText`), and `x` is `idText`. */
  protected isRegexWhitelistThrow(ifRaw: SyntaxNode, idText: string): boolean {
    const consequence = ifRaw.childForFieldName('consequence');
    if (!consequence) return false;
    const statements: SyntaxNode[] = consequence.type === 'statement_block'
      ? (consequence.namedChildren ?? []).filter((c: SyntaxNode) => c.type !== 'comment')
      : [consequence];
    const leaves = statements.some((c) => c.type === 'throw_statement') || statements.at(-1)?.type === 'return_statement';
    if (!leaves) return false;

    let cond = ifRaw.childForFieldName('condition');
    if (!cond) return false;
    while (cond.type === 'parenthesized_expression') {
      const inner = cond.namedChild(0) as SyntaxNode | null;
      if (!inner) return false;
      cond = inner;
    }

    let testCall: SyntaxNode | null = null;
    if (cond.type === 'unary_expression') {
      const op = cond.childForFieldName('operator');
      if (!op || op.text !== '!') return false;
      testCall = cond.childForFieldName('argument');
    } else if (cond.type === 'binary_expression') {
      const op = cond.childForFieldName('operator');
      const right = cond.childForFieldName('right');
      const left = cond.childForFieldName('left');
      if (!op || !right || !left) return false;
      const failOnFalse = right.type === 'false' && op.text === '===';
      const failOnTrue = right.type === 'true' && op.text === '!==';
      if (!failOnFalse && !failOnTrue) return false;
      testCall = left;
    } else {
      return false;
    }

    if (!testCall || testCall.type !== 'call_expression') return false;
    const fn = testCall.childForFieldName('function');
    if (!fn || fn.type !== 'member_expression') return false;
    const prop = fn.childForFieldName('property');
    const obj = fn.childForFieldName('object');
    if (!prop || !obj || prop.text !== 'test') return false;
    const regex = obj.type === 'regex' ? obj : this.constantRegex(obj);
    if (!regex) return false;
    const pattern = regex.childForFieldName('pattern')?.text ?? '';
    const flags = regex.childForFieldName('flags')?.text ?? '';
    if (!admitsOnlyIdentifierText(pattern, flags)) return false;
    const args = testCall.childForFieldName('arguments');
    const first = args?.namedChildren?.[0] ?? null;
    return first != null && first.type === 'identifier' && first.text === idText;
  }

  /** The regex literal a `const` name holds (`const NAME = /^…$/`), declared
   *  at the top level of the file. Null for anything else. */
  private constantRegex(name: SyntaxNode): SyntaxNode | null {
    if (name.type !== 'identifier') return null;
    let root: SyntaxNode = name;
    while (root.parent) root = root.parent;
    for (const stmt of root.namedChildren ?? []) {
      const decl = stmt.type === 'export_statement' ? stmt.childForFieldName('declaration') : stmt;
      if (decl?.type !== 'lexical_declaration' || !decl.text.startsWith('const')) continue;
      for (const d of decl.namedChildren ?? []) {
        if (d.type !== 'variable_declarator' || d.childForFieldName?.('name')?.text !== name.text) continue;
        const value = d.childForFieldName?.('value');
        return value?.type === 'regex' ? value : null;
      }
    }
    return null;
  }

  /** True when the identifier names the enclosing function's parameter AND a
   *  guard call (assert/validate/check/ensure/guard-prefixed) is invoked on it
   *  before its use.  Guards throw on invalid input, so a parameter that has
   *  passed one cannot carry unvalidated attacker data past the check. */
  protected isGuardValidatedParameter(identifierNode: ASTNode, ast: AST): boolean {
    const idRaw = getRawNode(identifierNode);
    const paramName = idRaw.text;
    const enclosing = this.findEnclosingScope(identifierNode, ast);
    if (!enclosing || enclosing === ast.root) return false;
    if (!this.getParamNames(enclosing).includes(paramName)) return false;

    if (this.findGuardLine(
      enclosing,
      idRaw,
      (first) => first.type === 'identifier' && first.text === paramName,
    ) !== -1) return true;
    return this.findRegexValidationThrowLine(enclosing, idRaw, paramName) !== -1;
  }

  /** True when the member expression names a class field (`this.X`) that a
   *  guard call (assert/validate/check/ensure/guard-prefixed) has validated
   *  before this use — e.g. `assertSqlIdentifier(this.tableName, 'table name')`
   *  in the constructor, then `FROM "${this.tableName}"` in a method.  A
   *  whitelist guard on a field holds across the object's life (the field is
   *  assigned only at construction), so the interpolation is provably safe.
   *  This is the field analogue of `isGuardValidatedParameter`, which only
   *  covers function parameters and so missed class-property interpolation. */
  protected isGuardValidatedMember(memberNode: ASTNode, ast: AST): boolean {
    const idRaw = getRawNode(memberNode);
    if (idRaw.type !== 'member_expression') return false;
    const prop = idRaw.childForFieldName('property');
    if (!prop) return false;
    const propName = prop.text;

    // Walk the raw parent chain to the enclosing class declaration (the ASTNode
    // parent chain is empty for detached nodes).
    let raw: SyntaxNode | null = idRaw.parent;
    while (raw) {
      if (raw.type === 'class_declaration' || raw.type === 'abstract_class_declaration') break;
      raw = raw.parent ?? null;
    }
    if (!raw) return false;
    const classId = raw.id;
    let classNode: ASTNode | null = null;
    this.walk(ast.root, (candidate) => {
      if (classNode) return;
      if (getRawNode(candidate).id === classId) classNode = candidate;
    });
    if (!classNode) return false;

    return this.findGuardLine(classNode, idRaw, (first) => {
      if (first.type !== 'member_expression') return false;
      const firstProp = first.childForFieldName('property');
      return firstProp != null && firstProp.text === propName;
    }) !== -1;
  }

  /** True when the identifier names a local (non-parameter) variable or loop
   *  variable that a guard call (assert/validate/check/ensure/guard-prefixed) has
   *  validated before this use, and which is not reassigned after that guard.
   *  The whitelist guard throws on invalid input, so a value that has passed it
   *  cannot carry unvalidated data past the check.  This is the local-variable
   *  analogue of `isGuardValidatedParameter` (parameters) and
   *  `isGuardValidatedMember` (class fields) — e.g. `for (const k of keys)
   *  assertSqlIdentifier(k, 'column name')` then `` `"${k}" = @${k}` ``.
   *
   *  Soundness: the guard must sit in the identifier's own enclosing scope (so a
   *  callback parameter shadowing a guarded outer variable is not blessed), and
   *  no reassignment may occur after the guard (a guard on an old value does not
   *  protect a later reassignment). */
  protected isGuardValidatedLocal(identifierNode: ASTNode, ast: AST): boolean {
    const idRaw = getRawNode(identifierNode);
    const name = idRaw.text;
    const enclosing = this.findEnclosingScope(identifierNode, ast);
    const scopeRoot = enclosing ?? ast.root;
    // Parameters are `isGuardValidatedParameter`'s province; a same-name match
    // here would otherwise reach a shadowed callback binding.
    if (enclosing && enclosing !== ast.root && this.getParamNames(enclosing).includes(name)) return false;

    const guardLine = this.findGuardLine(
      scopeRoot,
      idRaw,
      (first) => first.type === 'identifier' && first.text === name,
    );
    const regexLine = this.findRegexValidationThrowLine(scopeRoot, idRaw, name);
    const effective = guardLine === -1
      ? regexLine
      : (regexLine === -1 ? guardLine : Math.min(guardLine, regexLine));
    if (effective === -1) return false;
    // A guard on an old value does not protect a later reassignment.
    return !this.hasReassignment(scopeRoot, name, effective);
  }
}

// ---------------------------------------------------------------------------
// Cross-function safety analysis (Spec 33 Item 6 — sql-injection FP: taint
// tracking).  `isSafeInterpolation` decides whether an expression embedded in
// a ${…} substitution (or a `+`/`.concat()` operand) is provably safe to put
// in a SQL string — extending the static-constant check to: ternary expressions
// whose branches are all safe, static-array `.map().join()` chains, local
// function calls with a safe body and safe call sites, and guard-validated /
// call-site-provenanced function parameters.  Each of these clears a real
// false positive without weakening raw-input detection.
//
// Deliberately NOT cleared: manual quote-escaping (`x.replace(/'/g, "''")`).
// Single-quote doubling handles only the single-quote case — not backslash
// escapes, unicode quote variants, or numeric/identifier positions where a
// quote isn't the injection vector — so certifying it "safe" would actively
// bless a real vulnerability (silence reads as clearance).  Such input stays
// unresolved and is flagged as a potential injection.
// ---------------------------------------------------------------------------

/** Mutable traversal state threaded through the `isSafe*` recursion: `seen`
 *  guards cycles, `seenFns` guards mutually-recursive function calls, and
 *  `paramMap` binds function parameters to the values passed at the current
 *  call site so we can trace through local helper functions
 *  (`qualifiedIconRemote(alias)` with a literal alias).  Bundled into a single
 *  context object so the whole family shares one signature instead of six
 *  positional parameters each. */
interface SafetyContext {
  ast: AST;
  sourceCode: string;
  seen: Set<number>;
  seenFns: Set<string>;
  paramMap: Map<string, ASTNode | null>;
  /** Judging an object whose field is read: a guard call on it does not count. */
  wholeValueOnly?: boolean;
}

/** Scope-resolution inputs shared by the constant-tracing helpers: the local
 *  scope root, the enclosing function scope (or null at module level), and the
 *  full AST for program-level fallback searches. */
interface ScopeContext {
  scopeRoot: ASTNode;
  enclosing: ASTNode | null;
  ast: AST;
}

class TsSafetyAnalysis extends TsConstantResolution {

  /** Public entry point (LanguageAdapter.isSafeInterpolation). */
  isSafeInterpolation(node: ASTNode, ast: AST, sourceCode: string): boolean {
    return this.isSafeExpression(node, {
      ast,
      sourceCode,
      seen: new Set(),
      seenFns: new Set(),
      paramMap: new Map(),
    });
  }

  /**
   * Public entry point (LanguageAdapter.isEscapedInterpolation).  True when the
   * expression applies manual quote-doubling — `.replace(/'/g, "''")`,
   * `.replace(/"/g, '""')`, `.replaceAll("'", "''")`, or
   * `.split("'").join("''")` (and the double-quote variants).  Such input is
   * defended but NOT provably safe: single-quote doubling handles only the
   * single-quote vector, not backslash escapes, unicode quote variants, or
   * numeric/identifier positions.  The caller downgrades these from `critical`
   * to `high` rather than certifying them safe.
   */
  isEscapedInterpolation(node: ASTNode, sourceCode: string): boolean {
    // Source slice, not `raw.text` — web-tree-sitter's Node.text is unreliable
    // without a text provider (the adapter reads text via sourceCode.slice).
    const text = sourceCode.slice(node.range[0], node.range[1]).trim();
    if (!text) return false;

    // Quote-doubling is the *specific* defense: the search argument must be a
    // bare quote and the replacement that same quote doubled — `.replace(/'/g, "''")`
    // / `.replaceAll("'", "''")` (single) or `.replace(/"/g, '""')` /
    // `.replaceAll('"', '""')` (double). A generic `.replace()` whose replacement
    // merely happens to be a doubled quote — `replace('x', "''")` or
    // `replace(/x/g, "''")` — is NOT escaping and must not read as one. The
    // search quote and the replacement quote must match in kind.
    const singleReplace = /\.(?:replace|replaceAll)\s*\(\s*(?:\/'\/[a-z]*|"'")\s*,\s*"''"\s*\)/;
    const doubleReplace = /\.(?:replace|replaceAll)\s*\(\s*(?:\/"\/[a-z]*|'"')\s*,\s*'""'\s*\)/;
    if (singleReplace.test(text) || doubleReplace.test(text)) return true;

    // `.split("'").join("''")` — split on a quote, rejoin on its doubled form.
    const singleSplit = /\.split\(\s*"'"\s*\)\s*\.join\(\s*"''"\s*\)/;
    const doubleSplit = /\.split\(\s*'"'\s*\)\s*\.join\(\s*'""'\s*\)/;
    if (singleSplit.test(text) || doubleSplit.test(text)) return true;

    return false;
  }

  /** Recursive safety check against the traversal context in `ctx`. */
  protected isSafeExpression(node: ASTNode | null, ctx: SafetyContext): boolean {
    if (!node) return false;
    if (node === SAFE_STRING_NODE) return true;

    const raw = getRawNode(node);

    // `seen` is path-based (added on entry, removed on exit) and keyed by the
    // node's unique `id` — NOT `startIndex`, which collides between an
    // expression and its leading operand (a `binary_expression` and its left
    // string share a start offset).  Path-based semantics let a shared value
    // (one literal bound to two parameters) be re-checked via sibling branches
    // while still breaking true cycles (a node in its own ancestor chain).
    const key = raw.id;
    if (ctx.seen.has(key)) return false;
    ctx.seen.add(key);

    const result = this.evaluateSafeExpression(node, raw, ctx);

    ctx.seen.delete(key);
    return result;
  }

  /** Evaluate a single expression node's safety, dispatching on its AST type. */
  private evaluateSafeExpression(node: ASTNode, raw: SyntaxNode, ctx: SafetyContext): boolean {
    // Structural nodes (wrappers, binary, ternary) recurse into children.
    const structural = this.evaluateStructuralExpression(node, raw, ctx);
    if (structural !== null) return structural;

    switch (raw.type) {
      case 'string':
      case 'number':
      case 'true':
      case 'false':
      case 'null':
      case 'undefined':
      case 'regex':
        return true;
      case 'update_expression':
        // `x++` / `++x` / `x--` / `--x` run ToNumeric over the operand, so the
        // result is always digits, `NaN`, or `Infinity` — never attacker text.
        // Whatever `x` held (a string operand coerces to `NaN`, a BigInt to
        // digits), the interpolated output carries no quote, semicolon, or comment
        // marker, so it cannot escape a SQL string context. That is what makes a
        // `col = $${paramIndex++}` bind-index counter structural — not the
        // incidental fact that the value is numeric.
        return true;
      case 'identifier':
        return this.isSafeIdentifier(node, ctx);
      case 'template_string':
        return this.isSafeTemplateString(node, ctx);
      case 'array':
        return this.isSafeArray(node, ctx);
      case 'call_expression':
        return this.isSafeCallExpression(node, ctx);
      case 'object':
        return this.isSafeObject(raw, ctx);
      case 'subscript_expression':
        // Any element of a safe list (`TABLES[i]`) is safe, whatever the index.
        return this.isSafeExpression(this.wrapRaw(raw.childForFieldName('object')), ctx);
      case 'member_expression':
        // `t.name` on a safe value (an element of a list of literals); a class
        // field (`this.X`) that a whitelist guard has validated before this
        // use; anything else stays conservatively flagged.
        return this.isSafeMemberOfSafeValue(raw, ctx) || this.isGuardValidatedMember(node, ctx.ast)
          || memberCheckedByValidator(raw) || isFieldOnlyWrittenSafe(raw, {
          isSafe: (value) => this.isSafeExpression(this.wrapRaw(value), { ...ctx, paramMap: new Map() }),
          checks: (statement, name) => statement.type === 'if_statement' && this.isRegexWhitelistThrow(statement, name),
        });
      // object/class literals, await/async, etc. — a value we cannot prove safe.
      // Conservative: stay flagged.
      default:
        return false;
    }
  }

  /** Handle structural nodes that recurse into child expressions (parenthesized
   *  wrappers, type casts/assertions, ternaries, binary ops).  Returns `null`
   *  when the node is not structural, so the caller can fall through to the
   *  leaf switch. */
  private evaluateStructuralExpression(
    node: ASTNode,
    raw: SyntaxNode,
    ctx: SafetyContext,
  ): boolean | null {
    switch (raw.type) {
      case 'parenthesized_expression': {
        const inner = (node.children ?? []).find(
          (c) => !['(', ')'].includes((getRawNode(c)).type),
        );
        return this.isSafeExpression(inner ?? null, ctx);
      }
      case 'as_expression':
      case 'type_assertion':
      case 'satisfies_expression':
      case 'non_null_expression':
      // `await f()` settles to what `f()` resolves to: an async helper's return.
      case 'await_expression': {
        const inner = raw.namedChild(0);
        return this.isSafeExpression(this.wrapRaw(inner), ctx);
      }
      case 'ternary_expression': {
        const consequence = raw.childForFieldName('consequence');
        const alternative = raw.childForFieldName('alternative');
        return this.isSafeExpression(this.wrapRaw(consequence), ctx)
          && this.isSafeExpression(this.wrapRaw(alternative), ctx);
      }
      case 'binary_expression': {
        // A chain `a + b + c …` is judged operand by operand, left to right,
        // flattened without recursion: one level per operator re-wrapped the
        // whole left subtree each time (quadratic — a 2,000-term generated
        // query exhausted the heap) and a long chain overflowed the stack.
        const operands: SyntaxNode[] = [];
        const pending: (SyntaxNode | null)[] = [raw];
        while (pending.length > 0) {
          const part = pending.pop() ?? null;
          if (!part) return false;
          if (part.type !== 'binary_expression') {
            operands.push(part);
            continue;
          }
          pending.push(part.childForFieldName('right'), part.childForFieldName('left'));
        }
        return operands.every((operand) => this.isSafeExpression(this.wrapRaw(operand), ctx));
      }
      default:
        return null;
    }
  }

  /** Identifier safety: a bound parameter, compile-time constant, or validated
   *  parameter at all call sites. */
  private isSafeIdentifier(node: ASTNode, ctx: SafetyContext): boolean {
    const name = (getRawNode(node)).text;
    // A parameter bound at the current call site — recurse into its value.
    if (ctx.paramMap.has(name)) {
      return this.isSafeExpression(ctx.paramMap.get(name) ?? null, ctx);
    }
    // Compile-time constant (string/number/static array/imported symbol).
    const resolved = this.resolveLocalConstant(node, ctx.ast, ctx.sourceCode);
    if (resolved && resolved.isStatic) {
      return true;
    }
    if (this.isDeclarationValueSafe(node, ctx)) {
      return true;
    }
    if (!ctx.wholeValueOnly && (this.isGuardValidatedParameter(node, ctx.ast) || this.isGuardValidatedLocal(node, ctx.ast))) {
      return true;
    }
    if (this.isSafeLoopElement(node, ctx)) {
      return true;
    }
    if (this.isParamSafeAtAllCallSites(node, ctx)) {
      return true;
    }
    return false;
  }

  /** An object literal of safe values; `x.name` on a safe value; `t` bound
   *  by `for (const t of xs)` over a safe list (see tsLiteralTables). */
  private isSafeObject(raw: SyntaxNode, ctx: SafetyContext): boolean {
    return objectValuesSafe(raw, (n) => this.isSafeExpression(this.wrapRaw(n), ctx));
  }

  private isSafeMemberOfSafeValue(raw: SyntaxNode, ctx: SafetyContext): boolean {
    const object = fieldReadOperand(raw);
    // A guard on the object checks the object, not each field: `validate(t)`
    // vouches for `t.name` only when it checks `.name` (memberCheckedByValidator).
    return object !== null && this.isSafeExpression(this.wrapRaw(object), { ...ctx, wholeValueOnly: true });
  }

  private isSafeLoopElement(node: ASTNode, ctx: SafetyContext): boolean {
    const raw = getRawNode(node);
    const binding = this.findVisibleBinding(raw, raw.text, ctx.ast);
    if (binding?.kind !== 'loop') return false;
    const source = constOfLoopSource(binding.forStatement, raw.text);
    const judge = (n: SyntaxNode): boolean => this.isSafeExpression(this.wrapRaw(n), ctx);
    return source !== null && source.writes.every(judge) && judge(source.list);
  }

  /** A template string is safe only if every `${…}` substitution is safe. */
  private isSafeTemplateString(node: ASTNode, ctx: SafetyContext): boolean {
    for (const child of node.children ?? []) {
      const ct = (getRawNode(child)).type;
      if (ct !== 'template_substitution') continue;
      const inner = (child.children ?? []).find(
        (c) => (getRawNode(c)).type !== 'template_substitution',
      ) ?? child;
      if (!this.isSafeExpression(inner, ctx)) {
        return false;
      }
    }
    return true;
  }

  /** An array literal is safe only if every element is safe. */
  private isSafeArray(node: ASTNode, ctx: SafetyContext): boolean {
    for (const child of node.children ?? []) {
      const ct = (getRawNode(child)).type;
      if (ct === ',' || ct === '[' || ct === ']') continue;
      if (!this.isSafeExpression(child, ctx)) {
        return false;
      }
    }
    return true;
  }

  /** Decide whether a call expression is provably safe to embed in SQL. */
  protected isSafeCallExpression(node: ASTNode, ctx: SafetyContext): boolean {
    const raw = getRawNode(node);
    const fnNode = raw.childForFieldName('function');
    if (!fnNode) return false;

    // NOTE: manual quote-escaping (`x.replace(/'/g, "''")`) is deliberately NOT
    // treated as a sanitizer here — see the module-level comment above.  It
    // covers only the single-quote case and would otherwise bless a real
    // vulnerability.

    // 1. Static-array `.map().join()` chain (e.g. `FLAGS.map((c) => \`a.${c}\`).join(", ")`).
    if (this.isSafeMapJoin(node, ctx)) return true;

    // 2. `.join(sep)` on a provably-safe array — e.g. `where.join(' AND ')`
    //    where `where` is a literal `['col = ?']` clause array. The joined
    //    fragments and separator are safe, so the result is safe.
    if (this.isSafeJoin(node, ctx)) return true;

    // 3. Local function call with a safe body and safe call sites.
    if (this.isLocalFunctionCallSafe(node, ctx)) return true;

    return false;
  }

  /** True when the node is `.join(...)` over `.map(...)` of a static array whose
   *  callback body is safe for every element. */
  protected isSafeMapJoin(node: ASTNode, ctx: SafetyContext): boolean {
    const raw = getRawNode(node);
    const fnNode = raw.childForFieldName('function');
    if (!fnNode || fnNode.type !== 'member_expression') return false;
    const joinProp = fnNode.childForFieldName('property');
    const joinObj = fnNode.childForFieldName('object');
    if (!joinProp || !joinObj || joinProp.text !== 'join') return false;
    if (joinObj.type !== 'call_expression') return false;

    const mapFn = joinObj.childForFieldName('function');
    const mapArgs = joinObj.childForFieldName('arguments');
    if (!mapFn || mapFn.type !== 'member_expression') return false;
    const mapProp = mapFn.childForFieldName('property');
    const mapObj = mapFn.childForFieldName('object');
    if (!mapProp || !mapObj || mapProp.text !== 'map') return false;

    const callback = mapArgs?.namedChildren[0] ?? null;
    if (!callback || !['arrow_function', 'function_expression', 'function'].includes(callback.type)) return false;
    const cbParams = this.getParamNames(this.wrapRaw(callback)!);

    // A zero-parameter callback ignores every element, so the map output is a
    // constant list — safe regardless of the source array's contents. This is
    // the placeholder pattern `filePaths.map(() => '?').join(', ')`: the values
    // are bound out-of-band, so the interpolated text is only `?` placeholders.
    if (cbParams.length === 0) {
      return this.isBodySafeUnderParams(this.wrapRaw(callback)!, { ...ctx, paramMap: new Map() });
    }

    // The array being mapped must itself be provably safe (static array/const).
    if (!this.isSafeExpression(this.wrapRaw(mapObj), ctx)) return false;

    // The callback must be safe for any element — bind its first parameter to a
    // compile-time string sentinel and check the callback body.
    const bound = new Map<string, ASTNode | null>(ctx.paramMap);
    bound.set(cbParams[0], SAFE_STRING_NODE);
    return this.isBodySafeUnderParams(this.wrapRaw(callback)!, { ...ctx, paramMap: bound });
  }

  /** True when the node is a `.join(...)` whose receiver is a provably-safe array
   *  and whose separator is safe — e.g. `where.join(' AND ')` where `where` is a
   *  literal `['col = ?']` clause array. The values are bound out-of-band, so the
   *  joined text is only `col = ?` fragments, never raw data.
   *
   *  Boundary (same as `isSafeMapJoin`): the receiver's *initializer* is checked,
   *  not its later `.push()` mutations — intra-function, no taint tracking. An
   *  array declared safe and later `.push(userInput)`-ed is not caught here; that
   *  is the documented "partial coverage" of the taint-aware detector. */
  protected isSafeJoin(node: ASTNode, ctx: SafetyContext): boolean {
    const raw = getRawNode(node);
    const fnNode = raw.childForFieldName('function');
    if (!fnNode || fnNode.type !== 'member_expression') return false;
    const joinProp = fnNode.childForFieldName('property');
    const joinObj = fnNode.childForFieldName('object');
    if (!joinProp || !joinObj || joinProp.text !== 'join') return false;

    // The array being joined must be provably safe: a literal array, an
    // identifier whose declaration is a safe array, or a safe `.map()` chain.
    if (!this.isSafeExpression(this.wrapRaw(joinObj), ctx)) return false;

    // An identifier receiver is usually built up with `.push(...)` after its
    // declaration (the clause-template idiom). Every pushed element must also
    // be safe, otherwise a `['safe'].push(userInput).join()` would read as
    // cleared. (Index assignment `arr[i] = x` is not tracked — the same
    // boundary as `hasReassignment`, documented partial coverage.)
    if (joinObj.type === 'identifier'
        && !this.isArrayMutatedSafely(joinObj.text, node, ctx)) {
      return false;
    }

    // The separator (first argument) must be safe too.
    const args = raw.childForFieldName('arguments');
    const sep = args?.namedChildren?.[0] ?? null;
    if (sep && !this.isSafeExpression(this.wrapRaw(sep), ctx)) return false;

    return true;
  }

  /** True when every `.push()`/`.unshift()` on `name` within the enclosing scope
   *  of `callNode` passes a provably-safe argument. True when there are no such
   *  mutations (the declaration value alone is then the whole array). */
  protected isArrayMutatedSafely(name: string, callNode: ASTNode, ctx: SafetyContext): boolean {
    const enclosing = this.findEnclosingScope(callNode, ctx.ast);
    const scopeRoot = enclosing ?? ctx.ast.root;
    let safe = true;
    this.walk(scopeRoot, (n) => {
      if (!safe) return;
      const raw = getRawNode(n);
      if (raw.type !== 'call_expression') return;
      const fn = raw.childForFieldName('function');
      if (!fn || fn.type !== 'member_expression') return;
      const prop = fn.childForFieldName('property');
      const obj = fn.childForFieldName('object');
      if (!prop || !obj) return;
      if ((prop.text !== 'push' && prop.text !== 'unshift')
          || obj.type !== 'identifier' || obj.text !== name) return;
      const args = raw.childForFieldName('arguments');
      for (const a of (args?.namedChildren ?? [])) {
        if (!this.isSafeExpression(this.wrapRaw(a), ctx)) { safe = false; return; }
      }
    });
    return safe;
  }

  /** True when the node is a call to a local (in-file) function whose body is
   *  safe under the values passed at this call site. */
  protected isLocalFunctionCallSafe(node: ASTNode, ctx: SafetyContext): boolean {
    const raw = getRawNode(node);
    const fnNode = raw.childForFieldName('function');
    if (!fnNode || fnNode.type !== 'identifier') return false;
    const calleeName = fnNode.text;
    if (!calleeName || ctx.seenFns.has(calleeName)) return false;
    ctx.seenFns.add(calleeName);

    const decl = this.findFunctionDeclaration(calleeName, ctx.ast);
    if (!decl) return false;
    const paramNames = this.getParamNames(decl);
    const argNodes = this.getCallArgASTNodes(node);
    const bound = new Map<string, ASTNode | null>(ctx.paramMap);
    paramNames.forEach((p, i) => bound.set(p, argNodes[i] ?? null));
    return this.isBodySafeUnderParams(decl, { ...ctx, paramMap: bound });
  }

  /** Check a function's body returns only safe values, under the `paramMap`
   *  already bound in `ctx` to the values passed at the call site. */
  protected isBodySafeUnderParams(fnNode: ASTNode, ctx: SafetyContext): boolean {
    const raw = getRawNode(fnNode);
    const body = raw.childForFieldName('body');
    if (!body) return false;

    if (body.type === 'statement_block') {
      const returns: SyntaxNode[] = [];
      walkEach<SyntaxNode>(body, (x) => x.namedChildren, (n) => {
        if (n.type === 'return_statement') returns.push(n);
      });
      if (returns.length === 0) return false;
      for (const r of returns) {
        const expr = r.namedChildren.find((c) => c.type !== 'return_statement') ?? null;
        if (!expr) return false;
        if (!this.isSafeExpression(this.wrapRaw(expr), ctx)) return false;
      }
      return true;
    }

    // Arrow-function expression body (no braces).
    return this.isSafeExpression(this.wrapRaw(body), ctx);
  }

  /** True when the identifier names the enclosing function's parameter AND every
   *  in-file call site of that function passes a provably-safe value for that
   *  parameter position. */
  protected isParamSafeAtAllCallSites(identifierNode: ASTNode, ctx: SafetyContext): boolean {
    const idRaw = getRawNode(identifierNode);
    const paramName = idRaw.text;
    const enclosing = this.findEnclosingScope(identifierNode, ctx.ast);
    if (!enclosing || enclosing === ctx.ast.root) return false;
    const paramNames = this.getParamNames(enclosing);
    const paramIndex = paramNames.indexOf(paramName);
    if (paramIndex < 0) return false;
    const fnName = this.getFunctionName(enclosing);
    if (!fnName) return false;
    const callSites = this.findCallSites(fnName, ctx.ast);
    if (callSites.length === 0) return false;
    for (const site of callSites) {
      const arg = this.getCallArgASTNodes(site)[paramIndex];
      if (!arg) return false;
      if (!this.isSafeExpression(arg, { ...ctx, paramMap: new Map() })) return false;
    }
    return true;
  }

  /** True when the identifier names a local variable whose initializer is a
   *  provably-safe expression and which is never reassigned. */
  protected isDeclarationValueSafe(identifierNode: ASTNode, ctx: SafetyContext): boolean {
    const idRaw = getRawNode(identifierNode);
    const name = idRaw.text;
    const enclosing = this.findEnclosingScope(identifierNode, ctx.ast);
    const scopeRoot = enclosing ?? ctx.ast.root;
    const declNode = this.findVisibleDeclaration(idRaw, name, ctx.ast);
    if (!declNode) return false;
    const declLine = declNode.location.start.line;
    const reassigned = this.hasReassignment(scopeRoot, name, declLine)
      || (enclosing && enclosing !== ctx.ast.root ? this.hasReassignment(ctx.ast.root, name, declLine) : false);
    if (reassigned) return false;
    const declRaw = getRawNode(declNode);
    const valueRaw = declRaw.childForFieldName('value');
    if (!valueRaw) return false;
    // A list or object is only as safe as what the file later puts in it.
    if (valueRaw.type === 'array' || valueRaw.type === 'object') {
      const writes = contentWrites(getRawNode(ctx.ast.root), name);
      if (writes === null || !writes.every((w) => this.isSafeExpression(this.wrapRaw(w), ctx))) return false;
    }
    return this.isSafeExpression(this.wrapRaw(valueRaw), ctx);
  }
}

// ---------------------------------------------------------------------------
// Adapter (composes the slices above)
// ---------------------------------------------------------------------------

/** The names a node assigns (`x = …`, `x += …`) or increments (`x++`)
 *  anywhere inside it. */
function tsWrittenNames(node: SyntaxNode): Set<string> {
  const names = new Set<string>();
  walkEach<SyntaxNode>(node, (x) => x.namedChildren, (n) => {
    const target = n.type === 'assignment_expression' || n.type === 'augmented_assignment_expression'
      ? n.childForFieldName('left')
      : n.type === 'update_expression' ? n.childForFieldName('argument') : null;
    if (target?.type === 'identifier') names.add(target.text);
  });
  return names;
}

/** `if (x.length === 0) break;` / `if (!x.length) return …`: the loop leaves when `x` is empty. Returns `x`, or null. */
function tsLeavesWhenEmpty(stmt: SyntaxNode): string | null {
  const condition = stmt.childForFieldName('condition')?.text.replace(/[\s()]/g, '') ?? '';
  const m = /^(?:([\w.]+)\.length===?0|!([\w.]+)\.length)$/.exec(condition);
  const tested = m?.[1] ?? m?.[2];
  if (!tested) return null;
  const consequence = stmt.childForFieldName('consequence');
  const only = consequence?.type === 'statement_block'
    ? consequence.namedChildren.filter((c) => c && c.type !== 'comment')
    : consequence ? [consequence] : [];
  return only.length === 1 && (only[0]?.type === 'return_statement' || only[0]?.type === 'break_statement') ? tested : null;
}

/** Does a TypeScript loop body drain pages: leave when a fetch is empty, and advance from the whole of it? */
function tsDrainsPages(body: SyntaxNode): boolean {
  const values = body.namedChildren
    .map((s) => (s?.type === 'expression_statement' ? s.namedChildren[0] : null))
    .filter((e): e is SyntaxNode => e?.type === 'assignment_expression' || e?.type === 'augmented_assignment_expression')
    .map((e) => e.childForFieldName('right')?.text ?? '');
  return body.namedChildren.some((s) => {
    const tested = s?.type === 'if_statement' ? tsLeavesWhenEmpty(s) : null;
    return tested !== null && advancesFromWholeResult(values, tested);
  });
}

/** Calls whose awaited result is a pause: `sleep(ms)`, `delay(ms)`, timers/promises `setTimeout(ms)`, `step.sleep(…)`. */
const TS_WAIT_CALLEES = /^(?:sleep|delay|setTimeout)$/;

/**
 * Does a TypeScript loop body wait on every pass: a top-level `await` of a
 * pause (`await sleep(ms)`, `await step.sleep(name, d)`, `await new
 * Promise((r) => setTimeout(r, ms))`)? A pause inside a branch or a `catch`
 * runs only on that path and does not count.
 */
function tsWaitsEachPass(body: SyntaxNode): boolean {
  return body.namedChildren.some((s) => {
    const expr = s?.type === 'expression_statement' ? s.namedChild(0) : null;
    const awaited = expr?.type === 'await_expression' ? expr.namedChild(0) : null;
    if (awaited?.type === 'new_expression') {
      return awaited.childForFieldName('constructor')?.text === 'Promise' && /\bsetTimeout\s*\(/.test(awaited.text);
    }
    if (awaited?.type !== 'call_expression') return false;
    const callee = awaited.childForFieldName('function');
    const name = callee?.type === 'member_expression' ? callee.childForFieldName('property')?.text : callee?.text;
    return TS_WAIT_CALLEES.test(name ?? '');
  });
}

/** Expressions that hand a call's result straight on, unread. */
const RESULT_PASS_THROUGH = new Set(['await_expression', 'parenthesized_expression', 'non_null_expression', 'as_expression', 'satisfies_expression']);

/**
 * Whether `sibling` is an overload signature of the function or method `name` (`function parse(s: string): A;`,
 * a class's `find(id: string): T;`), bare or exported: the implementation's doc sits above the first of them.
 */
function isOverloadOf(sibling: SyntaxNode, name: string | undefined): boolean {
  if (!name) return false;
  const signature = sibling.type === 'export_statement' ? sibling.childForFieldName?.('declaration') : sibling;
  return (signature?.type === 'function_signature' || signature?.type === 'method_signature')
    && signature.childForFieldName?.('name')?.text === name;
}

/**
 * Tree sitter type script adapter.
 */
export class TreeSitterTypeScriptAdapter extends TsSafetyAnalysis implements LanguageAdapter {
  /**
   * Every name the file declares, with its binding and scope (`tsDeclaredBindings`).
   * @param ast - The parsed file.
   * @param sourceCode - The file's source text.
   * @returns One entry per declared name, in declaration order.
   */
  declaredBindings(ast: AST, sourceCode: string): readonly DeclaredBinding[] {
    return tsDeclaredBindings(ast, this, sourceCode);
  }

  /**
   * The tokens under which an unproven interpolation is safe: it is when the
   * imported guards it passes before use are validators of it (settled in
   * src/languages/typescript/importedGuards.ts). Null when it is unsafe whatever they do.
   *
   * @param node - The unproven interpolated expression.
   * @param ast - The file's syntax tree.
   * @param sourceCode - The file's text.
   * @returns The tokens, sorted, or null.
   */
  siblingConstantDependencies(node: ASTNode, ast: AST, sourceCode: string): readonly string[] | null {
    const tokens: string[] = [];
    this.importedGuards = tokens;
    let safe: boolean;
    try {
      safe = this.isSafeInterpolation(node, ast, sourceCode);
    } finally {
      this.importedGuards = null;
    }
    return safe && tokens.length > 0 ? [...new Set(tokens)].sort() : null;
  }

  /**
   * The values the module exports under their own names that are not
   * functions, each with its declaration's JSDoc (see tsExportedValues).
   *
   * @param ast - The parsed file.
   * @returns One entry per exported value name, in source order.
   */
  extractExportedValues(ast: AST): ExportedValueInfo[] {
    return tsExportedValues(getRawNode(ast.root), (declaration) => this.extractDocumentation(declaration));
  }

  /**
   * Each React component the file declares, with its props, hooks and child
   * elements, read by the component scan (test and story files included).
   *
   * @param ast - The parsed file.
   * @param sourceCode - The file's source.
   * @param filePath - The file's path.
   * @returns One entry per component, keyed by name and start line.
   */
  componentDetails(ast: AST, sourceCode: string, filePath: string): ComponentDetail[] {
    const options = { ...DEFAULT_COMPONENT_SCAN, includeTests: true, includeStories: true, extractImports: false };
    return scanParsedFile(ast, sourceCode, filePath, options).components.map((c) => ({
      name: c.name,
      line: c.lineNumber ?? 0,
      ...(c.props ? { props: c.props } : {}),
      ...(c.hooks ? { hooks: c.hooks } : {}),
      ...(c.jsxElements ? { jsxElements: c.jsxElements } : {}),
    }));
  }
}

/** Nodes whose `return` belongs to another callable, not the enclosing function. */
const TS_OWN_SCOPES = new Set([
  'function_declaration', 'function_expression', 'arrow_function', 'generator_function',
  'generator_function_declaration', 'method_definition', 'class_declaration', 'class',
]);

/** Wrappers that leave a value as written: `[…] as const`, `x satisfies T`, `(x)`, `x!`. */
const TS_VALUE_WRAPPERS = new Set(['as_expression', 'satisfies_expression', 'parenthesized_expression', 'non_null_expression']);

/**
 * Is a `for` loop's count written in the source: it starts its counter at a
 * number literal and compares it with one (`for (let i = 0; i < 3; i++)`)?
 * @param loop A raw `for_statement`.
 * @returns True when both the start and the bound are number literals.
 */
function countedBySource(loop: ReturnType<typeof getRawNode>): boolean {
  const declarator = loop.childForFieldName('initializer')?.namedChildren.find((c) => c?.type === 'variable_declarator');
  const counter = declarator?.childForFieldName('name')?.text;
  if (!counter || declarator?.childForFieldName('value')?.type !== 'number') return false;
  const statement = loop.childForFieldName('condition');
  const test = statement?.type === 'expression_statement' ? statement.namedChildren[0] : statement;
  if (test?.type !== 'binary_expression' || !['<', '<=', '>', '>='].includes(test.childForFieldName('operator')?.text ?? '')) return false;
  const [left, right] = [test.childForFieldName('left'), test.childForFieldName('right')];
  return (left?.text === counter && right?.type === 'number') || (right?.text === counter && left?.type === 'number');
}

/** A `for` increment that advances by more than one: `i += size`, `i += 100`
 *  (not `i += 1`, `i++`). Only an additive step is a batch. */
function stepsByBatch(increment: ReturnType<typeof getRawNode> | null | undefined): boolean {
  if (increment?.type !== 'augmented_assignment_expression') return false;
  if (increment.childForFieldName('operator')?.text !== '+=') return false;
  const by = increment.childForFieldName('right');
  return !!by && by.text.trim() !== '1';
}
