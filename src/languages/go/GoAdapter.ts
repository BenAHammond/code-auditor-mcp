/**
 * Go language adapter using tree-sitter-go WASM parser.
 *
 * Provides real AST-based analysis for Go source files. Replaces the previous
 * regex-based stub that returned empty arrays for most queries.
 *
 * The class is split across a small inheritance chain (Spec-33
 * interface-segregation): each link contributes a cohesive slice of the
 * adapter so no single class exceeds the SOLID class-size threshold. The
 * chain is ordered leaf-first (traversal/name/doc/build helpers) so every
 * method's callee lives in an ancestor class.
 */

import { walkASTNodes, walkEach } from '../astWalk.js';
import { collectParseErrors } from '../tree-sitter/parseErrors.js';
import type { FunctionBlock } from '../../facts/symbols.js';
import { functionBlocksOf, type BlockGrammar } from '../tree-sitter/blockStatements.js';
import path from 'node:path';
import { matchesNodePattern } from '../nodePattern.js';
import { goRepeatingLoops } from './goLoopRepeats.js';
import { goconstCountsLiteral } from './goconstPositions.js';
import { baseTypeName } from '../typeName.js';
import { buildGoImportMap, defaultPackageName, isGoNonDbStdlibPackage } from './goResolution.js';
import { calleeText } from './goSyntax.js';
import { goCommentText } from './declarationDocs.js';
import { goHandedHandle } from './goHandedHandle.js';
import { FORMAT_VERB, goConcatOperands, goFormatCall, goNameValues, goSqlArgumentValues, goSqlPackageNames, goSqlArgument, goStatementSqlText, isGoSafeSqlExpression, isGoStringConcatenation, isGoStringLiteral, type GoSyntaxNode } from './goSqlSafety.js';
import { DEFAULT_SQL_DIALECT, isSqlEvidence } from '../sql/sqlAst.js';
import type { Node as TreeSitterNode } from 'web-tree-sitter';
import { parseWithRecovery } from '../tree-sitter/parser.js';
import { toASTNode, toSourceLocation } from '../tree-sitter/converter.js';
import { boundNames, type BindingLists } from '../tree-sitter/bindingNames.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { cyclomaticComplexity } from '../complexity.js';
import { GO_COMPLEXITY } from './complexitySyntax.js';
import type {
  AST,
  ASTNode,
  ClassInfo,
  DynamicPart,
  ExportInfo,
  FunctionInfo,
  ImportInfo,
  ImportSpecifier,
  InterfaceInfo,
  LanguageAdapter,
  NodePattern,
  ParameterInfo,
  ParseError,
  PropertyInfo,
  ResolvedConstant,
  SourceLocation,
  LoopShape,
  CallTarget,
  MemberAccess,
  DeclaredValue,
  ForEachParts,
  DeclaredBinding,
} from '../types.js';
import { NOT_A_LOOP } from '../types.js';
import { functionDeclarationBindings } from '../tree-sitter/functionDeclarationBindings.js';
import { listedArguments } from '../tree-sitter/callArguments.js';
import { type ShapeGrammar, withShapes } from '../syntaxShape.js';

/** Where Go keeps calls, member accesses (selectors) and string literals. */
/** Go's statement vocabulary for a function's largest blocks. */
const GO_BLOCKS: BlockGrammar = {
  kinds: {
    if_statement: 'if',
    expression_switch_statement: 'switch',
    type_switch_statement: 'switch',
    select_statement: 'switch',
    for_statement: 'loop',
    return_statement: 'return',
    short_var_declaration: 'declaration',
    var_declaration: 'declaration',
    const_declaration: 'declaration',
    expression_statement: 'call',
    call_expression: 'call',
    defer_statement: 'defer',
    go_statement: 'go',
  },
  comments: new Set(['comment']),
  statementBodies: new Set(['block']),
  statementList: 'statement_list',
};

const GO_SHAPES: ShapeGrammar = {
  nonTextValues: new Set(['int_literal', 'float_literal', 'imaginary_literal', 'true', 'false', 'nil', 'composite_literal', 'func_literal']),
  returns: new Set(['return_statement']),
  calls: { call_expression: 'function' },
  identifiers: new Set(['identifier']),
  members: { selector_expression: ['operand', 'field'] },
  escapedStrings: new Set(['interpreted_string_literal']),
  rawStrings: new Set(['raw_string_literal']),
  interpolations: new Set(),
  records: {
    composite_literal: {
      body: 'body', entries: { keyed_element: 'key' }, values: { keyed_element: 'value' }, keyWrapper: 'literal_element',
      typeField: 'type', namedTypes: new Set(['type_identifier', 'qualified_type', 'generic_type']),
    },
  },
  declarators: { short_var_declaration: ['left', 'right'], var_spec: ['name', 'value'], const_spec: ['name', 'value'] },
  lists: new Set(['expression_list']),
  parentheses: new Set(['parenthesized_expression']),
  indexes: { index_expression: 'operand' },
  forEach: { for_statement: { clause: 'range_clause', element: 'left', iterable: 'right', body: 'body' } },
  functions: new Set(['function_declaration', 'method_declaration', 'func_literal']),
  assignments: { short_var_declaration: ['left', 'right'], var_spec: ['name', 'value'], assignment_statement: ['left', 'right'] },
  addressOf: { unary_expression: 'operand' },
  controlBlocks: new Set(['if_statement', 'for_statement', 'expression_switch_statement', 'type_switch_statement', 'select_statement']),
  typeDeclarations: new Set(['type_declaration', 'type_spec']),
  statementBoundaries: new Set(['expression_statement', 'return_statement', 'for_statement', 'block']),
  comments: new Set(['comment']),
  declarationGroups: new Set(['var_declaration']),
  binaries: new Set(['binary_expression']),
};
import { advancesFromWholeResult } from '../loopCursor.js';
import { GO_VOCABULARY } from './vocabulary.js';

/** Go nodes that bind a name in the enclosing function. */
const GO_BINDING_LISTS: BindingLists = {
  parameter_declaration: (n) => n.childrenForFieldName('name'),
  variadic_parameter_declaration: (n) => [n.childForFieldName('name')],
  short_var_declaration: (n) => n.childForFieldName('left')?.namedChildren ?? [],
  var_spec: (n) => n.childrenForFieldName('name'),
  range_clause: (n) => n.childForFieldName('left')?.namedChildren ?? [],
};

// ---------------------------------------------------------------------------
// Source code storage
// ---------------------------------------------------------------------------

const sourceCodeMap = new WeakMap<AST, string>();

// ---------------------------------------------------------------------------
// Traversal + name/documentation + Go-specific helpers slice (leaf helpers,
// called across later chunks, so they form the base of the chain)
// ---------------------------------------------------------------------------

/**
 * tree-sitter-go emits a plain function as `function_declaration` and a method
 * (a function with a receiver) as `method_declaration`. Every "is this a
 * function?" question in this adapter goes through this one predicate, so a
 * method can never again be invisible to one extraction and visible to another.
 */
export function isGoFunctionNode(nodeType: string): boolean {
  return nodeType === 'function_declaration' || nodeType === 'method_declaration';
}

class GoTraversalHelpers {
  // -- Tree traversal helpers ------------------------------------------------

  protected walk(node: ASTNode, visitor: (node: ASTNode) => void): void {
    walkASTNodes(node, (n) => visitor(n));
  }


  protected extractName(node: TreeSitterNode): string | null {
    switch (node.type) {
      case 'function_declaration':
      case 'method_declaration':
      case 'type_spec':
      case 'field_declaration':
      case 'method_elem': {
        const nameNode = node.childForFieldName?.('name');
        if (nameNode) return nameNode.text;
        return null;
      }

      case 'import_spec': {
        const nameNode = node.childForFieldName?.('name');
        if (nameNode) return nameNode.text;
        for (const child of node.namedChildren) {
          if (
            child.type === 'interpreted_string_literal' ||
            child.type === 'raw_string_literal'
          ) {
            return child.text.slice(1, -1);
          }
        }
        return null;
      }

      case 'package_identifier':
      case 'identifier':
        return node.text;

      default:
        return null;
    }
  }

  protected cleanCommentText(comment: string): string {
    if (comment.startsWith('/*')) {
      let inner = comment.slice(2, -2);
      inner = inner
        .split('\n')
        .map((line) => line.replace(/^\s*\*\s?/, ''))
        .join('\n');
      return inner.trim();
    }
    if (comment.startsWith('//')) {
      return comment.replace(/^\/\/\s*/, '').trim();
    }
    return comment.trim();
  }

  // -- Go-specific helpers ---------------------------------------------------

  /** A Go method attaches to its type anywhere in the type's package (directory). */
  methodScopeOf(file: string): string {
    return path.dirname(file);
  }

  /** go/token.IsExported: the first rune is an upper-case letter. */
  isExportedName(name: string): boolean {
    return /^\p{Lu}/u.test(name);
  }

  protected isExportedGo(name: string): boolean {
    return name.length > 0 && name[0] === name[0].toUpperCase();
  }

  protected getReceiverType(node: TreeSitterNode): string | undefined {
    const receiver = node.childForFieldName?.('receiver');
    if (!receiver) return undefined;

    for (const child of receiver.namedChildren) {
      if (child.type === 'parameter_declaration') {
        const typeNode = child.childForFieldName?.('type');
        if (typeNode) return typeNode.text;
      }
    }

    return undefined;
  }

  protected getReturnType(node: TreeSitterNode): string | null {
    if (!isGoFunctionNode(node.type)) return null;
    const result = node.childForFieldName?.('result');
    if (result) return result.text.trim();
    return null;
  }

  protected extractParameters(
    node: TreeSitterNode,
    _sourceCode: string
  ): ParameterInfo[] {
    const params: ParameterInfo[] = [];
    const paramList = node.childForFieldName?.('parameters');

    if (!paramList) return params;

    for (const child of paramList.namedChildren) {
      // `a, b int` is ONE parameter_declaration naming TWO parameters, and
      // `...string` is a variadic_parameter_declaration. Emit one parameter
      // per name; an unnamed parameter (`func(int, string)`) is one per type.
      if (child.type !== 'parameter_declaration' && child.type !== 'variadic_parameter_declaration') continue;
      const typeNode = child.childForFieldName?.('type');
      const names = child.namedChildren.filter((c: TreeSitterNode) => c.type === 'identifier');
      const variadic = child.type === 'variadic_parameter_declaration';
      const type = typeNode ? (variadic ? `...${typeNode.text}` : typeNode.text) : undefined;
      if (names.length === 0) {
        params.push({ name: typeNode?.text ?? child.text ?? '<unknown>', type, optional: variadic });
        continue;
      }
      for (const nameNode of names) {
        params.push({ name: nameNode.text, type, optional: variadic });
      }
    }

    return params;
  }

  protected findNamedChildren(node: TreeSitterNode, type: string): TreeSitterNode[] {
    return node.namedChildren.filter((c: TreeSitterNode) => c.type === type);
  }
}

// ---------------------------------------------------------------------------
// Pattern matching + documentation/complexity + build helpers slice
// ---------------------------------------------------------------------------

class GoAnalysis extends GoTraversalHelpers {
  /**
   * A Go function or method node's parameters (name, declared type,
   * optional, default), as extractFunctions reports them.
   *
   * @param fn - A function or method node.
   * @returns The parameters, or nothing for a node without a parameter list.
   */
  functionParameters(fn: ASTNode): ParameterInfo[] {
    return this.extractParameters(getRawNode(fn), '');
  }

  /**
   * A Go function or method's largest top-level blocks.
   *
   * @param fn - A function or method node.
   * @returns The blocks, or nothing when no block dominates.
   */
  functionBlocks(fn: ASTNode): FunctionBlock[] {
    return functionBlocksOf(fn, GO_BLOCKS);
  }

  protected matchesPattern(node: ASTNode, pattern: NodePattern): boolean {
    return matchesNodePattern(node, pattern, (n) => this.extractName(getRawNode(n)));
  }

  protected extractDocumentation(node: TreeSitterNode): string | null {
    const parent = node.parent;
    if (!parent) return null;

    const siblings = parent.children;
    let myIndex = -1;
    for (let i = 0; i < siblings.length; i++) {
      if (siblings[i].equals(node)) {
        myIndex = i;
        break;
      }
    }

    if (myIndex === -1) return null;

    // A Go doc comment is the comment group directly above the declaration
    // (go/doc): each line adjacent to the next, no blank line between, and
    // never a trailing comment that ends another line's code.
    const comments: string[] = [];
    let nextRow = node.startPosition.row;
    for (let i = myIndex - 1; i >= 0; i--) {
      const sibling = siblings[i];
      if (sibling.type !== 'comment') {
        if (sibling.isNamed) break;
        continue;
      }
      if (sibling.endPosition.row !== nextRow - 1) break;
      const before = siblings[i - 1];
      if (before && before.type !== 'comment' && before.endPosition.row === sibling.startPosition.row) break;
      comments.unshift(sibling.text);
      nextRow = sibling.startPosition.row;
    }

    // go/doc's text: directive lines (`//go:generate`, `//nolint`) are not
    // documentation, so a group of directives alone documents nothing.
    return goCommentText(comments) || null;
  }

  /** gocyclo's rule, from the one shared counter the code index also reads. */
  protected calculateComplexity(node: TreeSitterNode): number {
    return cyclomaticComplexity(node, GO_COMPLEXITY);
  }

  // -- Build helpers ---------------------------------------------------------

  protected buildFunctionInfo(
    node: TreeSitterNode,
    sourceCode: string
  ): FunctionInfo | null {
    const name = this.extractName(node);
    const isMethod = node.type === 'method_declaration';
    const isExported = name ? this.isExportedGo(name) : false;
    const className = isMethod ? this.getReceiverType(node) : undefined;
    const returnType = this.getReturnType(node);
    const jsDoc = this.extractDocumentation(node);
    const parameters = this.extractParameters(node, sourceCode);

    return {
      name: name ?? '<anonymous>',
      location: toSourceLocation(node),
      parameters,
      returnType: returnType ?? undefined,
      isAsync: false,
      isExported,
      isMethod,
      className,
      jsDoc: jsDoc ?? undefined,
      visibility: isExported ? 'public' : 'private',
    };
  }

  protected buildStructAsClass(
    _typeSpec: TreeSitterNode,
    nameNode: TreeSitterNode,
    typeNode: TreeSitterNode,
    allFunctions: FunctionInfo[]
  ): ClassInfo | null {
    const name = nameNode.text;
    const isExported = this.isExportedGo(name);
    // A single `type Foo struct { ... }` declaration carries its doc comment
    // as a sibling of the enclosing `type_declaration`; a grouped
    // `type ( ... )` declaration carries it as a sibling of the `type_spec`.
    // Try the `type_spec` level first, then fall back to the `type_declaration`.
    let jsDoc = this.extractDocumentation(_typeSpec);
    if (!jsDoc && _typeSpec.parent?.type === 'type_declaration') {
      jsDoc = this.extractDocumentation(_typeSpec.parent);
    }

    // Collect fields as properties. The grammar nests them in a
    // `field_declaration_list` under the `struct_type`.
    const properties: PropertyInfo[] = [];
    const fieldList = this.findNamedChildren(typeNode, 'field_declaration_list')[0] ?? typeNode;
    for (const field of this.findNamedChildren(fieldList, 'field_declaration')) {
      const propName = this.extractName(field);
      const typeNode_ = field.childForFieldName?.('type');
      if (propName) {
        properties.push({
          name: propName,
          type: typeNode_?.text,
          visibility: this.isExportedGo(propName) ? 'public' : 'private',
          isStatic: false,
          isReadonly: false,
        });
      }
    }

    // Match methods with this receiver type
    const methods: FunctionInfo[] = allFunctions.filter(
      (fn) => fn.className !== undefined && baseTypeName(fn.className) === name
    );

    return {
      name,
      location: toSourceLocation(nameNode),
      methods,
      properties,
      isAbstract: false,
      isExported,
      jsDoc: jsDoc ?? undefined,
    };
  }

  protected buildImportInfo(spec: TreeSitterNode): ImportInfo | null {
    const source = spec.childForFieldName('path')?.text.slice(1, -1) ?? '';
    const alias = spec.childForFieldName('name')?.text;

    if (!source) return null;

    // A Go import binds one name to the whole package: its alias, else the
    // package name (the path's last segment). `_` (side effects only) and `.`
    // (declarations merged into the file's scope) bind no name.
    const binding = alias ?? defaultPackageName(source);
    return {
      source,
      specifiers: alias === '_' || alias === '.' ? [] : [
        {
          name: binding,
          isDefault: false,
          isNamespace: true,
        },
      ],
      location: toSourceLocation(spec),
    };
  }

  protected buildInterfaceInfo(
    nameNode: TreeSitterNode,
    typeNode: TreeSitterNode
  ): InterfaceInfo | null {
    const name = nameNode.text;
    const isExported = this.isExportedGo(name);
    const members: InterfaceInfo['members'] = [];

    for (const member of typeNode.namedChildren) {
      if (member.type === 'method_elem') {
        const memberNameNode = member.childForFieldName?.('name');
        if (memberNameNode) {
          members.push({
            name: memberNameNode.text,
            type: 'method' as const,
            location: toSourceLocation(member),
          });
        }
      } else if (member.type === 'type_elem') {
        const embeddedName =
          member.childForFieldName?.('name')?.text ?? member.text;
        if (embeddedName) {
          members.push({
            name: embeddedName,
            type: 'property' as const,
            location: toSourceLocation(member),
          });
        }
      }
    }

    return {
      name,
      location: toSourceLocation(nameNode),
      members,
      isExported,
    };
  }
}

// ---------------------------------------------------------------------------
// Parsing + AST navigation slice
// ---------------------------------------------------------------------------

class GoParserCore extends GoAnalysis {
  readonly name = 'go';
  /** What the shared readers ask of this language's files (../vocabulary.ts). */
  readonly vocabulary = GO_VOCABULARY;
  readonly formats = ['go'] as const;
  readonly fileExtensions = ['.go'];

  // -- File detection -------------------------------------------------------

  supportsFile(filePath: string): boolean {
    return filePath.endsWith('.go');
  }

  // -- Parsing --------------------------------------------------------------

  async parse(filePath: string, content: string): Promise<AST> {
    const tree = await parseWithRecovery('go', false, content);
    if (!tree) throw new Error(`Failed to parse Go file: ${filePath}`);

    const errors: ParseError[] = [];
    errors.push(...collectParseErrors(tree.rootNode));

    const root = toASTNode(tree.rootNode, undefined, 'go');

    const ast: AST = {
      root,
      language: 'go',
      filePath,
      errors,
      dispose: () => tree.delete(),
    };

    sourceCodeMap.set(ast, content);
    return ast;
  }

  // -- AST Navigation -------------------------------------------------------

  findNodes(ast: AST, pattern: NodePattern): ASTNode[] {
    const results: ASTNode[] = [];
    this.walk(ast.root, (node) => {
      if (this.matchesPattern(node, pattern)) {
        results.push(node);
      }
    });
    return results;
  }

  getParent(node: ASTNode): ASTNode | null {
    return node.parent ?? null;
  }

  getChildren(node: ASTNode): ASTNode[] {
    return node.children ?? [];
  }

  // -- Node Information -----------------------------------------------------

  getNodeType(node: ASTNode): string {
    return node.type;
  }

  getNodeText(node: ASTNode, sourceCode: string): string {
    return sourceCode.slice(node.range[0], node.range[1]);
  }

  getNodeName(node: ASTNode): string | null {
    return this.extractName(getRawNode(node));
  }
}

// ---------------------------------------------------------------------------
// Language-specific extraction slice
// ---------------------------------------------------------------------------

class GoExtraction extends GoParserCore {
  extractFunctions(ast: AST): FunctionInfo[] {
    const sourceCode = sourceCodeMap.get(ast) ?? '';
    const functions: FunctionInfo[] = [];

    this.walk(ast.root, (astNode) => {
      const node = getRawNode(astNode);
      if (isGoFunctionNode(node.type)) {
        const fn = this.buildFunctionInfo(node, sourceCode);
        if (fn) functions.push(fn);
      }
    });

    return functions;
  }

  extractClasses(ast: AST): ClassInfo[] {
    const classes: ClassInfo[] = [];

    // Collect every function and method so methods can be matched to their struct
    const allFunctions = this.extractFunctions(ast);

    this.walk(ast.root, (astNode) => {
      const node = getRawNode(astNode);
      if (node.type === 'type_declaration') {
        const specs = this.findNamedChildren(node, 'type_spec');
        for (const spec of specs) {
          const nameNode = spec.childForFieldName?.('name');
          if (!nameNode) continue;

          const typeNode = spec.childForFieldName?.('type');
          if (!typeNode || typeNode.type !== 'struct_type') continue;

          const structInfo = this.buildStructAsClass(
            spec,
            nameNode,
            typeNode,
            allFunctions
          );
          if (structInfo) classes.push(structInfo);
        }
      }
    });

    return classes;
  }

  extractImports(ast: AST): ImportInfo[] {
    const imports: ImportInfo[] = [];

    this.walk(ast.root, (astNode) => {
      const node = getRawNode(astNode);
      if (node.type === 'import_declaration') {
        // `import "fmt"` holds its import_spec directly; the grouped form
        // `import ( ... )` (the usual one) nests them in an import_spec_list.
        const specs = node.namedChildren.flatMap((c: TreeSitterNode) =>
          c.type === 'import_spec_list' ? c.namedChildren : [c]);
        for (const spec of specs) {
          if (spec.type === 'import_spec') {
            const imp = this.buildImportInfo(spec);
            if (imp) imports.push(imp);
          }
        }
      }
    });

    return imports;
  }

  extractExports(ast: AST): ExportInfo[] {
    const exports: ExportInfo[] = [];

    this.walk(ast.root, (astNode) => {
      const node = getRawNode(astNode);

      // Package-level exports only: a method is reached through its type, so
      // `method_declaration` is deliberately not a package export here.
      if (node.type === 'function_declaration') {
        const name = this.extractName(node);
        if (name && this.isExportedGo(name)) {
          exports.push({
            name,
            location: toSourceLocation(node),
            isDefault: false,
          });
        }
      } else if (node.type === 'type_declaration' || node.type === 'var_declaration') {
        const specType = node.type === 'type_declaration' ? 'type_spec' : 'var_spec';
        for (const spec of this.findNamedChildren(node, specType)) {
          this.pushExportedSpec(exports, spec);
        }
      }
    });

    return exports;
  }

  /** Push a type/var spec's exported name into `exports`. */
  private pushExportedSpec(exports: ExportInfo[], spec: TreeSitterNode): void {
    const nameNode = spec.childForFieldName?.('name');
    if (nameNode && this.isExportedGo(nameNode.text)) {
      exports.push({
        name: nameNode.text,
        location: toSourceLocation(nameNode),
        isDefault: false,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Predicates + advanced-features slice
// ---------------------------------------------------------------------------

class GoPredicates extends GoExtraction {
  isClass(node: ASTNode): boolean {
    const n = getRawNode(node);
    if (n.type === 'type_spec') {
      const typeNode = n.childForFieldName?.('type');
      return typeNode?.type === 'struct_type';
    }
    return n.type === 'struct_type';
  }

  isFunction(node: ASTNode): boolean {
    return isGoFunctionNode((getRawNode(node)).type);
  }

  isMethod(node: ASTNode): boolean {
    const n = getRawNode(node);
    return n.type === 'method_declaration';
  }

  isLoop(node: ASTNode): boolean {
    return (getRawNode(node)).type === 'for_statement';
  }

  /**
   * A `for` statement's shape: a range over a composite literal (or a name
   * holding only literals) walks a literal; any other range, and a three-clause
   * loop with a condition, walks data; `for {}`, `for cond {}` and a
   * three-clause loop with no condition walk nothing.
   *
   * @param node A node.
   * @returns The loop's shape; not-a-loop for anything but a `for` statement.
   */
  callArguments(call: ASTNode): readonly ASTNode[] {
    if (call.type !== 'call_expression') return [];
    return listedArguments(this.getChildren(call).find((c) => c.type === 'argument_list'));
  }

  repeatingLoops(node: ASTNode): ASTNode[] {
    return goRepeatingLoops(node);
  }

  describeLoop(node: ASTNode): LoopShape {
    const n = getRawNode(node);
    if (n.type !== 'for_statement') return NOT_A_LOOP;
    // A block's statements sit in a `statement_list` in this grammar.
    const block = n.childForFieldName('body');
    const statements = block?.namedChildren.find((c) => c?.type === 'statement_list') ?? block;
    const last = statements?.namedChildren.filter((c) => c && c.type !== 'comment').at(-1);
    const endsInExit = last?.type === 'return_statement' || last?.type === 'break_statement';
    const writes = goWrittenNames(n);
    const range = n.namedChildren.find((c) => c?.type === 'range_clause');
    const waitsEachPass = goWaitsEachPass(statements?.namedChildren ?? []);
    if (range) return { walks: goRangesOverLiteral(range.childForFieldName('right')) ? 'literal' : 'data', endsInExit, writes, waitsEachPass };
    const clause = n.namedChildren.find((c) => c?.type === 'for_clause');
    const drainsPages = goDrainsPages(statements?.namedChildren ?? []);
    if (clause && goCountedBySource(clause)) return { walks: 'literal', endsInExit, writes, waitsEachPass };
    return { walks: clause?.childForFieldName('condition') ? 'data' : 'none', endsInExit, writes, drainsPages, waitsEachPass };
  }

  isStringLiteral(node: ASTNode): boolean {
    const t = getRawNode(node).type;
    return t === 'interpreted_string_literal' || t === 'raw_string_literal';
  }

  isCountedLiteralPosition(literal: ASTNode): boolean {
    return goconstCountsLiteral(getRawNode(literal));
  }

  /**
   * A struct tag is never a counted position (goconst skips it), so no Go
   * literal needs this second exemption. @returns false.
   */
  isStringContent(_node: ASTNode): boolean {
    return false;
  }

  localBindingNames(scope: ASTNode): Set<string> {
    return boundNames(scope, GO_BINDING_LISTS, 'identifier');
  }

  isMetadataLiteral(_literal: ASTNode): boolean {
    return false;
  }

  isVariableDeclaration(node: ASTNode): boolean {
    const t = (getRawNode(node)).type;
    return (
      t === 'var_declaration' ||
      t === 'short_var_declaration' ||
      t === 'var_spec' ||
      t === 'const_declaration'
    );
  }

  // -- Advanced Features ----------------------------------------------------

  getDocumentation(node: ASTNode): string | null {
    return this.extractDocumentation(getRawNode(node));
  }

  getComplexity(node: ASTNode): number {
    return this.calculateComplexity(getRawNode(node));
  }
}

// ---------------------------------------------------------------------------
// Optional capabilities slice
// ---------------------------------------------------------------------------

/** `if len(x) == 0 { return … }` / `{ break }`: the loop leaves when `x` is empty. Returns `x`, or null. */
function goLeavesWhenEmpty(stmt: TreeSitterNode): string | null {
  const condition = stmt.childForFieldName('condition')?.text.replace(/\s+/g, '') ?? '';
  const tested = /^len\(([\w.]+)\)==0$/.exec(condition)?.[1];
  if (!tested) return null;
  const block = stmt.childForFieldName('consequence');
  const body = block?.namedChildren.find((c) => c?.type === 'statement_list') ?? block;
  const only = body?.namedChildren.filter((c) => c && c.type !== 'comment');
  return only?.length === 1 && (only[0]?.type === 'return_statement' || only[0]?.type === 'break_statement') ? tested : null;
}

/** Does a Go loop drain pages: leave when a fetch is empty, and advance from the whole of it? */
function goDrainsPages(statements: readonly (TreeSitterNode | null)[]): boolean {
  const values = statements
    .filter((s): s is TreeSitterNode => s?.type === 'assignment_statement')
    .map((s) => s.childForFieldName('right')?.text ?? '');
  return statements.some((s) => {
    const tested = s?.type === 'if_statement' ? goLeavesWhenEmpty(s) : null;
    return tested !== null && advancesFromWholeResult(values, tested);
  });
}

/**
 * Does a Go loop body wait on every pass: a top-level `time.Sleep(d)`, or a
 * top-level receive from a timer (`<-time.After(d)`, `<-ticker.C`)? A pause
 * inside an `if err != nil` branch runs only on that path and does not count.
 */
function goWaitsEachPass(statements: readonly (TreeSitterNode | null)[]): boolean {
  return statements.some((s) => {
    const expr = s?.type === 'expression_statement' ? s.namedChild(0) : null;
    if (expr?.type === 'call_expression') return expr.childForFieldName('function')?.text === 'time.Sleep';
    if (expr?.type !== 'unary_expression' || expr.childForFieldName('operator')?.text !== '<-') return false;
    const from = expr.childForFieldName('operand');
    if (from?.type === 'call_expression') return from.childForFieldName('function')?.text === 'time.After';
    return from?.type === 'selector_expression' && from.childForFieldName('field')?.text === 'C';
  });
}

/** Go's answers about names: plain name references, package-bound names and declared bindings. */
class GoNameShapes extends withShapes(GoPredicates, GO_SHAPES) {
  /**
   * The file's function declarations as bindings; methods, vars and types are not read.
   * @param ast - The parsed file.
   * @param _sourceCode - Unused: names are read from the nodes.
   * @returns One function binding per named declaration.
   */
  declaredBindings(ast: AST, _sourceCode: string): readonly DeclaredBinding[] {
    return functionDeclarationBindings(ast, this, (node) => node.type === 'function_declaration');
  }

  /** @param node - Any node. @returns Whether it is a plain `identifier` name reference. */
  isIdentifier(node: ASTNode): boolean {
    return node.type === 'identifier';
  }

  /** Go's receiver is a named parameter, never a keyword. @returns false. */
  isSelfReference(_node: ASTNode): boolean {
    return false;
  }

  namespaceBindings(root: ASTNode): ReadonlySet<string> {
    const names = new Set<string>();
    for (const spec of getRawNode(root).descendantsOfType('import_spec')) {
      if (!spec) continue;
      const alias = spec.childForFieldName('name')?.text;
      if (alias === '_' || alias === '.') continue;
      const path = spec.childForFieldName('path')?.text.slice(1, -1) ?? '';
      const name = alias ?? defaultPackageName(path);
      if (name) names.add(name);
    }
    return names;
  }
}

class GoOptionalCapabilities extends GoNameShapes {
  extractInterfaces(ast: AST): InterfaceInfo[] {
    const interfaces: InterfaceInfo[] = [];

    this.walk(ast.root, (astNode) => {
      const node = getRawNode(astNode);
      if (node.type === 'type_declaration') {
        const specs = this.findNamedChildren(node, 'type_spec');
        for (const spec of specs) {
          const nameNode = spec.childForFieldName?.('name');
          const typeNode = spec.childForFieldName?.('type');

          if (nameNode && typeNode?.type === 'interface_type') {
            const ifaceInfo = this.buildInterfaceInfo(nameNode, typeNode);
            if (ifaceInfo) interfaces.push(ifaceInfo);
          }
        }
      }
    });

    return interfaces;
  }
}

// ---------------------------------------------------------------------------
// Adapter (composes the slices above)
// ---------------------------------------------------------------------------

/** The names a node assigns (`x = …`, `x += …`), increments (`x++`) or takes
 *  the address of (`&x`) anywhere inside it. */
function goWrittenNames(node: TreeSitterNode): Set<string> {
  const names = new Set<string>();
  walkEach<TreeSitterNode>(node, (x) => x.namedChildren, (n) => {
    if (n.type === 'assignment_statement') {
      for (const target of n.childForFieldName('left')?.namedChildren ?? []) if (target?.type === 'identifier') names.add(target.text);
    } else if (n.type === 'inc_statement' || n.type === 'dec_statement') {
      const operand = n.namedChildren[0];
      if (operand?.type === 'identifier') names.add(operand.text);
    } else if (n.type === 'unary_expression' && n.childForFieldName('operator')?.text === '&') {
      const operand = n.childForFieldName('operand');
      if (operand?.type === 'identifier') names.add(operand.text);
    }
  });
  return names;
}

/** A `for` clause whose counter starts at and is compared with integer
 *  literals (`for i := 0; i < 3; i++`): a count fixed by the source, like `range 3`. */
function goCountedBySource(clause: TreeSitterNode): boolean {
  const init = clause.childForFieldName('initializer');
  if (init?.type !== 'short_var_declaration') return false;
  const counter = init.childForFieldName('left')?.namedChildren;
  const start = init.childForFieldName('right')?.namedChildren;
  if (counter?.length !== 1 || start?.length !== 1 || start[0]?.type !== 'int_literal') return false;
  const name = counter[0]?.text;
  const test = clause.childForFieldName('condition');
  if (test?.type !== 'binary_expression' || !['<', '<=', '>', '>='].includes(test.childForFieldName('operator')?.text ?? '')) return false;
  const [left, right] = [test.childForFieldName('left'), test.childForFieldName('right')];
  return (left?.text === name && right?.type === 'int_literal') || (right?.text === name && left?.type === 'int_literal');
}

/** A range operand written as a literal (a collection, or a count: `range 25`),
 *  or a name assigned only literals (`tables := []string{…}`, a package `var`). */
function goRangesOverLiteral(right: TreeSitterNode | null): boolean {
  const isLiteral = (node: { readonly type: string }): boolean => node.type === 'composite_literal' || node.type === 'int_literal';
  if (!right) return false;
  if (isLiteral(right)) return true;
  if (right.type !== 'identifier') return false;
  const values = goNameValues(right);
  return values !== null && values.length > 0 && values.every(isLiteral);
}

/**
 * The syntax-tree node a Go reader's node stands for, found again in its own
 * tree by position and type: the readers' {@link GoSyntaxNode} view is a
 * subset, and the analyzers need the full node.
 */
function treeNodeOf(root: TreeSitterNode, n: GoSyntaxNode): TreeSitterNode | null {
  const end = n.startIndex + n.text.length;
  for (let t: TreeSitterNode | null = root.descendantForIndex(n.startIndex, end); t; t = t.parent) {
    if (t.startIndex < n.startIndex || t.endIndex > end) return null;
    if (t.type === n.type && t.startIndex === n.startIndex && t.endIndex === end) return t;
  }
  return null;
}

/**
 * A database call's SQL argument as analyzer nodes: the argument, or every
 * value assigned to the variable it names (see {@link goSqlArgumentValues}),
 * with that variable's name.
 */
function sqlValueNodes(call: TreeSitterNode): { nodes: ASTNode[]; name: string | null } {
  const { values, name } = goSqlArgumentValues(call);
  const nodes = values
    .map((v) => treeNodeOf(call.tree.rootNode, v))
    .filter((t): t is TreeSitterNode => t !== null)
    .map((t) => toASTNode(t, undefined, 'go'));
  return { nodes, name };
}

/**
 * Tree sitter go adapter.
 */
export class TreeSitterGoAdapter extends GoOptionalCapabilities implements LanguageAdapter {
  // -- String Construction Capabilities (v3.4.7) ----------------------------

  /**
   * Returns true when the node is a dynamically-constructed string in Go:
   * - call_expression with fmt.Sprintf / fmt.Sprint / fmt.Sprintf / strings.Join
   * - binary_expression with + operator (string concatenation)
   * Plain string literals (interpreted_string_literal, raw_string_literal)
   * are never dynamic.
   *
   * @param node - The node to judge.
   * @returns True when the string is built at run time.
   */
  isDynamicStringConstruction(node: ASTNode): boolean {
    return this.dynamicConstruction(node, new Set());
  }

  /**
   * {@link isDynamicStringConstruction} with the calls already followed. A
   * variable reassigned from a call that takes it (`q = strings.TrimSpace(q)`)
   * names that call among its own values; following it again is a cycle, and
   * it adds nothing the first visit did not.
   *
   * @param node - The node to judge.
   * @param followed - Ids of the calls whose SQL argument was already followed.
   * @returns True when the string is built at run time.
   */
  private dynamicConstruction(node: ASTNode, followed: Set<number>): boolean {
    const raw = getRawNode(node);
    const type = raw.type;

    if (type === 'call_expression') {
      const func = raw.childForFieldName?.('function');
      if (!func) return false;

      // fmt.Sprintf("format", args...) — dynamic
      // strings.Join(parts, "sep") — dynamic
      // fmt.Sprint(args...) — dynamic
      if (isDynamicFormatFunction(func.text)) {
        return true;
      }

      // A database call: only its SQL argument can inject. The arguments
      // after it are bound values the driver never splices into the SQL. A
      // variable argument stands for every value assigned to it.
      if (followed.has(raw.id)) return false;
      followed.add(raw.id);
      return sqlValueNodes(raw).nodes.some((v) => this.dynamicConstruction(v, followed));
    }

    if (type === 'binary_expression') {
      return isGoStringConcatenation(raw);
    }

    return false;
  }

  /**
   * Gets the dynamic parts of a Go string construction.
   * - For fmt.Sprintf: args after the format string are dynamic
   * - For binary +: non-literal operands are dynamic
   * - For strings.Join: the parts slice is dynamic
   *
   * @param node - The string construction.
   * @param sourceCode - The file's source text.
   * @returns The parts not fixed at compile time.
   */
  getDynamicParts(node: ASTNode, sourceCode: string): DynamicPart[] {
    return this.dynamicParts(node, sourceCode, new Set());
  }

  /**
   * {@link getDynamicParts} with the calls already followed; see
   * {@link dynamicConstruction} for the cycle this stops.
   *
   * @param node - The string construction.
   * @param sourceCode - The file's source text.
   * @param followed - Ids of the calls whose SQL argument was already followed.
   * @returns The parts not fixed at compile time.
   */
  private dynamicParts(node: ASTNode, sourceCode: string, followed: Set<number>): DynamicPart[] {
    const raw = getRawNode(node);
    const type = raw.type;

    // For call_expressions that aren't known fmt/strings functions,
    // walk into the first argument that is itself a dynamic string construction.
    if (type === 'call_expression') {
      const funcText = raw.childForFieldName?.('function')?.text ?? '';
      const isKnownFormatter = /^(fmt\.|strings\.)(Sprintf|Fprintf|Errorf|Appendf|Sprint|Sprintln|Append|Appendln|Join|Scanf|Fprint|Fprintln|Sscanf)$/u.test(funcText);
      if (!isKnownFormatter) {
        // A variable argument: the parts of every value assigned to it, less
        // the variable itself (`q = q + " AND b = ?"` extends what q held).
        if (followed.has(raw.id)) return [];
        followed.add(raw.id);
        const { nodes, name } = sqlValueNodes(raw);
        return nodes
          .flatMap((v) => this.dynamicParts(v, sourceCode, followed))
          .filter((part) => name === null || part.text.trim() !== name);
      }
      return this.extractCallDynamicParts(raw, sourceCode);
    }

    if (type === 'binary_expression') {
      return extractBinaryDynamicParts(node, sourceCode);
    }

    return [];
  }

  /**
   * Extracts dynamic parts from a call_expression's argument list.
   * fmt.Sprintf("format", arg1...): skips the format string (first arg).
   * strings.Join(parts, "sep"): first arg is dynamic.
   */
  private extractCallDynamicParts(raw: TreeSitterNode, sourceCode: string): DynamicPart[] {
    const parts: DynamicPart[] = [];
    const argsNode = raw.childForFieldName?.('arguments');
    if (!argsNode) return parts;

    const namedChildren = argsNode.namedChildren;
    const funcText = raw.childForFieldName?.('function')?.text ?? '';
    const isFormatFunc = /^fmt\.(Sprintf|Fprintf|Errorf|Appendf)$/u.test(funcText);
    const startIdx = isFormatFunc ? 1 : 0;
    // An argument filling a numeric verb (`%d`, `%f`, `%t`) prints only digits
    // or a boolean, whatever its value: it carries no SQL text.
    const scalar = goFormatCall(raw)?.scalar;

    for (let i = startIdx; i < namedChildren.length; i++) {
      if (scalar?.[i - startIdx]) continue;
      const arg = namedChildren[i];
      const argType = arg.type;
      // Skip string literals (they're the separator or static parts)
      if (argType === 'interpreted_string_literal' || argType === 'raw_string_literal') continue;
      const text = sourceCode.slice(arg.startIndex, arg.endIndex);
      const isId = /^[\p{L}_][\p{L}\p{N}_]*$/u.test(text.trim());
      // `toASTNode` registers the raw node in the `rawNodes` WeakMap. A plain
      // object literal here would leave it unregistered, so the identifier's
      // `resolveLocalConstant` → `findEnclosingScopeGo` → `getRawNode` chain
      // throws "ASTNode is not backed by a registered tree-sitter node". It
      // also yields the canonical 1-based location rather than the raw 0-based
      // row/column the old hand-built object carried.
      parts.push({ text: text.trim(), isIdentifier: isId, node: toASTNode(arg, undefined, 'go') });
    }
    return parts;
  }

  /**
   * Whether a dynamic part of a SQL string is value-free: a constant, a quoted
   * identifier (`pgx.Identifier{…}.Sanitize()`), a number, or a numbered
   * placeholder (`fmt.Sprintf("x = $%d", len(args))`). See goSqlSafety.ts.
   */
  isSafeInterpolation(node: ASTNode, _ast: AST, _sourceCode: string): boolean {
    return isGoSafeSqlExpression(getRawNode(node));
  }

  /**
   * `fmt.Sprintf` with a literal format, split at its verbs (see
   * {@link goFormatCall}); the values are this adapter's nodes for the
   * arguments filling each verb.
   *
   * @param node - A call node.
   * @param _sourceCode - Unused: the syntax tree carries the text.
   * @returns The format pieces and value nodes, or null.
   */
  formatCall(node: ASTNode, _sourceCode: string): { pieces: readonly string[]; values: readonly { node: ASTNode; scalar: boolean }[] } | null {
    if (node.type !== 'call_expression') return null;
    const split = goFormatCall(getRawNode(node));
    if (!split) return null;
    const args = this.getChildren(node).find((c) => c.type === 'argument_list');
    const byStart = new Map((args ? this.getChildren(args) : []).map((a) => [a.range[0], a]));
    const values: { node: ASTNode; scalar: boolean }[] = [];
    for (const [i, v] of split.values.entries()) {
      const at = byStart.get(v.startIndex);
      if (!at) return null;
      values.push({ node: at, scalar: split.scalar[i] });
    }
    return { pieces: split.pieces, values };
  }

  /**
   * A parameter of the enclosing function, not a method receiver (see
   * {@link goHandedHandle}).
   *
   * @param identifier - An identifier node.
   * @param _sourceCode - Unused: the syntax tree carries the text.
   * @returns The parameter's declared type text, or null when the name is not a parameter.
   */
  handedHandle(identifier: ASTNode, _sourceCode: string): { typeText: string | null } | null {
    return goHandedHandle(getRawNode(identifier));
  }

  /**
   * `fmt.Sprintf`'s format argument, a literal or not, with Go's verb pattern.
   *
   * @param node - A call node.
   * @param _sourceCode - Unused: the syntax tree carries the text.
   * @returns The format argument and verb pattern, or null.
   */
  formatTemplate(node: ASTNode, _sourceCode: string): { format: ASTNode; verbs: RegExp; escapedPercent: string } | null {
    if (node.type !== 'call_expression' || calleeText(getRawNode(node)) !== 'fmt.Sprintf') return null;
    const args = this.getChildren(node).find((c) => c.type === 'argument_list');
    const format = args ? this.getChildren(args).find((c) => c.type !== '(' && c.type !== ')' && c.type !== ',' && c.type !== 'comment') : undefined;
    return format ? { format, verbs: FORMAT_VERB, escapedPercent: '%%' } : null;
  }

  /**
   * Does the code throw away what this call returns? True when the call stands
   * as a statement, or its first result is assigned to `_`
   * (`_, err := tx.ExecContext(…)`); a method on the result
   * (`res.RowsAffected()`, `row.Scan(&id)`) reads it.
   *
   * @param call - A `call_expression` node.
   * @returns True when nothing reads the call's result.
   */
  callResultDiscarded(call: ASTNode): boolean {
    let node = getRawNode(call);
    while (node.parent?.type === 'parenthesized_expression') node = node.parent;
    const parent = node.parent;
    // A method on the result (`res.RowsAffected()`, `row.Scan(&id)`) reads it.
    if (!parent || parent.type === 'selector_expression') return false;
    if (parent.type === 'expression_statement') return true;
    const stmt = parent.type === 'expression_list' ? parent.parent : null;
    if ((stmt?.type !== 'short_var_declaration' && stmt?.type !== 'assignment_statement') || stmt.childForFieldName('right')?.id !== parent.id) return false;
    const first = stmt.childForFieldName('left')?.namedChildren[0];
    return first?.type === 'identifier' && first.text === '_';
  }

  /**
   * One round trip per method call whose SQL argument reads as a SQL statement
   * (directly, or through the variable it was built in): `db.QueryRowContext`
   * with six subqueries is one site; `rows.Scan`, `rows.Next`, `tx.Commit`
   * send no statement, and neither does a function of a non-database
   * standard-library package (`fmt.Errorf("delete rounds: %w", err)`,
   * `fmt.Sprintf("SELECT …")`): its text only reads like SQL.
   *
   * @param ast - The parsed Go file.
   * @param _sourceCode - Unused: the syntax tree carries the text.
   * @returns Each site's 1-based call position and the method name.
   */
  querySites(ast: AST, _sourceCode: string): readonly { line: number; column: number; method: string }[] {
    const out: { line: number; column: number; method: string }[] = [];
    const imports = buildGoImportMap(ast, this);
    const stdlibCall = (callee: GoSyntaxNode): boolean => {
      const operand = callee.childForFieldName('operand');
      return operand?.type === 'identifier' && isGoNonDbStdlibPackage(imports.get(operand.text) ?? '');
    };
    // SQL handed through a standard-library string function is still the
    // call's SQL: `tx.ExecContext(ctx, strings.ReplaceAll(ddl, "old", name))`.
    const throughStdlib = (call: GoSyntaxNode): string | null => {
      const arg = goSqlArgument(call);
      const fn = arg?.type === 'call_expression' ? arg.childForFieldName('function') : null;
      return arg && fn?.type === 'selector_expression' && stdlibCall(fn) ? goStatementSqlText(arg) : null;
    };
    walkEach<ASTNode>(ast.root, (x) => x.children, (node) => {
      if (node.type === 'call_expression') {
        const raw = getRawNode(node);
        const callee = raw.childForFieldName('function');
        const method = callee?.type === 'selector_expression' && !stdlibCall(callee) ? callee.childForFieldName('field') : null;
        const sql = method ? goStatementSqlText(raw) ?? throughStdlib(raw) : null;
        if (method && sql !== null && isSqlEvidence(sql, DEFAULT_SQL_DIALECT)) {
          out.push({ line: node.location.start.line, column: node.location.start.column, method: method.text });
        }
      }
    });
    return out;
  }

  /** A `context.Context` parameter is ambient request scope, not an input. */
  isAmbientParameter(parameter: ParameterInfo): boolean {
    return parameter.type === 'context.Context';
  }

  /**
   * The package-level names from sibling files a dynamic SQL part is safe
   * given — safe if each is a `const` in the package. See goSqlPackageNames.
   */
  siblingConstantDependencies(node: ASTNode, _ast: AST, _sourceCode: string): readonly string[] | null {
    return goSqlPackageNames(getRawNode(node));
  }

  /**
   * The one value a Go identifier holds: the expression assigned to it in its
   * enclosing function, else at package level of its file (a `const` or `var`
   * block). Null when it has no single visible value — a parameter, several
   * assignments, a multi-value call result, or a declaration in another file.
   *
   * @param identifierNode - The identifier use.
   * @param _ast - Unused: the syntax tree is reached from the identifier.
   * @param _sourceCode - Unused: the syntax tree carries the text.
   * @returns The value's text, its line, the value node, and whether it is a
   *   placeholder-only literal.
   */
  resolveLocalConstant(identifierNode: ASTNode, _ast: AST, _sourceCode: string): ResolvedConstant | null {
    const raw = getRawNode(identifierNode);
    if (raw.type !== 'identifier') return null;
    const values = goNameValues(raw);
    if (!values || values.length !== 1) return null;
    const [value] = values;
    const initText = value.text.trim();
    const isStatic = initText === '""' || initText === '``' ||
      (/^["'\s?,\[\]\(\)\.\w]+$/.test(initText) && (initText.includes('"?"') || initText.includes("'?'")));
    const valueNode = toASTNode(value as unknown as TreeSitterNode, undefined, 'go');
    return { initText, isStatic, declLine: valueNode.location.start.line, valueNode };
  }

  /** Walk parent chain to find enclosing function scope in Go. */
  protected findEnclosingScopeGo(node: ASTNode): ASTNode | null {
    let current: ASTNode | null = node;
    while (current) {
      const t = (getRawNode(current)).type;
      if (isGoFunctionNode(t) || t === 'source_file') {
        return current;
      }
      current = current.parent ?? null;
    }
    return null;
  }

  /** Find declaration of targetName within scopeRoot. */
  protected findDeclInScopeGo(scopeRoot: ASTNode, targetName: string): ASTNode | null {
    let result: ASTNode | null = null;
    this.walk(scopeRoot, (astNode) => {
      if (result) return;
      const t = (getRawNode(astNode)).type;
      if (t === 'short_var_declaration') {
        // Check left side for identifier match
        const raw = getRawNode(astNode);
        const left = (raw as any).childForFieldName?.('left') as TreeSitterNode;
        if (left && left.text === targetName) {
          result = astNode;
        }
      } else if (t === 'var_spec' || t === 'const_spec') {
        const raw = getRawNode(astNode);
        const name = (raw as any).childForFieldName?.('name') as TreeSitterNode;
        if (name && name.text === targetName) {
          result = astNode;
        }
      }
    });
    return result;
  }

  /** Check for reassignment (bare = without :=) of targetName after declLine. */
  protected hasReassignmentGo(scopeRoot: ASTNode, targetName: string, declLine: number): boolean {
    let found = false;
    this.walk(scopeRoot, (astNode) => {
      if (found) return;
      const t = (getRawNode(astNode)).type;
      if (t === 'assignment_statement') {
        if (astNode.location.start.line < declLine) return;
        const raw = getRawNode(astNode);
        const left = (raw as any).childForFieldName?.('left');
        if (left && left.text === targetName) {
          found = true;
        }
      }
    });
    return found;
  }
}

/**
 * Whether a call_expression's function name denotes a dynamic string formatter
 * (fmt.Sprint*, fmt.Errorf, strings.Join, etc.).
 */
function isDynamicFormatFunction(funcText: string): boolean {
  if (funcText === 'fmt.Sprintf' || funcText === 'fmt.Sprint' ||
      funcText === 'fmt.Sprintln' || funcText === 'fmt.Appendf' ||
      funcText === 'fmt.Appendln' || funcText === 'fmt.Append' ||
      funcText === 'fmt.Errorf' || funcText === 'fmt.Fprintf' ||
      funcText === 'fmt.Fprintln' || funcText === 'fmt.Fprint' ||
      funcText === 'strings.Join' || funcText === 'fmt.Scanf') {
    return true;
  }

  // Also check for selector_expression patterns: pkg.Symbol()
  const selectorMatch = /^(.*?\.)?(Sprintf|Sprint|Sprintln|Join|Appendf|Errorf|Fprintf)$/.test(funcText);
  if (selectorMatch) {
    // Verify it's actually fmt.* or strings.*
    return funcText.startsWith('fmt.') || funcText.startsWith('strings.');
  }

  return false;
}

/**
 * Extracts dynamic parts from a Go binary string-concatenation expression
 * (a + b + c). Non-literal operands are dynamic; literals and the `+` operator
 * are skipped.
 */
function extractBinaryDynamicParts(node: ASTNode, _sourceCode: string): DynamicPart[] {
  return goConcatOperands(getRawNode(node))
    .filter((operand) => !isGoStringLiteral(operand))
    .map((operand) => ({
      text: operand.text.trim(),
      isIdentifier: operand.type === 'identifier',
      node: toASTNode(operand as unknown as TreeSitterNode, undefined, 'go'),
    }));
}
