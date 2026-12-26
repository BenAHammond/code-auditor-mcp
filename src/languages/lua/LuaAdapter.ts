/**
 * Lua language adapter over the tree-sitter-lua WASM grammar
 * (`@tree-sitter-grammars/tree-sitter-lua`, pinned in package.json).
 *
 * Scope: parsing, navigation, and the function surface (qualified names,
 * `---` documentation, complexity) that indexing and search read. Lua has no
 * classes, interfaces or import/export statements; `extractClasses` and
 * `extractExports` return nothing, and `extractImports` returns the literal
 * `require("x")` calls. The rest of Lua's module structure — a WoW addon's
 * `.toc` load order and its shared `local _, ns = ...` namespace table — is read
 * by `luaModules.ts`, not by the syntax layer.
 *
 * Syntax errors: a Lua chunk with a syntax error does not load at all (the
 * compiler rejects the whole chunk), and tree-sitter-lua's recovery typically
 * folds the remainder of the chunk into one ERROR node, so a partial tree is not
 * evidence of the file's code. `parse()` therefore throws {@link LuaSyntaxError}
 * naming the first error's line and column; the pipeline records that file as
 * `parse failed` (with the message) and analyzes every other file.
 */

import { walkASTNodes } from '../astWalk.js';
import type { FunctionBlock } from '../../facts/symbols.js';
import { functionBlocksOf, type BlockGrammar } from '../tree-sitter/blockStatements.js';
import { plainTree, type SyntaxNode } from '../tree-sitter/syntaxTree.js';
import { parseWithRecovery } from '../tree-sitter/parser.js';
import { toASTNode } from '../tree-sitter/converter.js';
import { parseSyncWithGrammar } from '../tree-sitter/astFromParse.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import type {
  AST,
  ASTNode,
  ClassInfo,
  ParameterInfo,
  ExportInfo,
  FunctionInfo,
  ImportInfo,
  LanguageAdapter,
  NodePattern,
  NodePredicates,
  LoopShape,
  CallTarget,
  MemberAccess,
  DeclaredValue,
  ForEachParts,
  DeclaredBinding,
} from '../types.js';
import { NOT_A_LOOP } from '../types.js';
import { functionDeclarationBindings } from '../tree-sitter/functionDeclarationBindings.js';
import {
  collectLuaFunctions,
  firstLuaSyntaxError,
  luaComplexity,
  luaDocAnchor,
  luaDocumentation,
  luaVariablePath,
  type LuaFunctionEntry,
} from './luaSyntax.js';
import { readLuaModule, readTocLoads } from './luaModules.js';
import { listedArguments } from '../tree-sitter/callArguments.js';
import { type ShapeGrammar, withShapes } from '../syntaxShape.js';
import { LUA_VOCABULARY } from './vocabulary.js';

/** Where Lua keeps calls, member accesses (`t.f`, `t:m`) and string literals. */
/** Lua's statement vocabulary for a function's largest blocks. */
export const LUA_BLOCKS: BlockGrammar = {
  kinds: {
    if_statement: 'if',
    for_statement: 'loop',
    while_statement: 'loop',
    repeat_statement: 'loop',
    return_statement: 'return',
    variable_declaration: 'declaration',
    local_variable_declaration: 'declaration',
    function_call: 'call',
  },
  comments: new Set(['comment']),
  statementBodies: new Set(['block']),
};

const LUA_SHAPES: ShapeGrammar = {
  nonTextValues: new Set(['number', 'true', 'false', 'nil', 'table_constructor', 'function_definition']),
  returns: new Set(['return_statement']),
  calls: { function_call: 'name' },
  identifiers: new Set(['identifier']),
  members: { dot_index_expression: ['table', 'field'], method_index_expression: ['table', 'method'] },
  escapedStrings: new Set(),
  rawStrings: new Set(),
  interpolations: new Set(),
  contentFields: { string: 'content' },
  records: { table_constructor: { entries: { field: 'name' }, values: { field: 'value' } } },
  parentheses: new Set(['parenthesized_expression']),
  indexes: { bracket_index_expression: 'table' },
  functions: new Set(['function_declaration', 'function_definition']),
  controlBlocks: new Set(['if_statement', 'for_statement', 'while_statement']),
  statementBoundaries: new Set(['return_statement', 'for_statement', 'while_statement', 'block']),
  comments: new Set(['comment']),
};

/** Thrown by {@link TreeSitterLuaAdapter.parse} for a chunk that does not compile. */
export class LuaSyntaxError extends Error {
  /**
   * @param filePath - The file whose chunk failed to compile.
   * @param line - 1-based line of the earliest error site.
   * @param column - 1-based column of the earliest error site.
   * @param detail - What was found there (`unexpected keyword "end"`).
   */
  constructor(
    readonly filePath: string,
    readonly line: number,
    readonly column: number,
    detail: string,
  ) {
    super(`Lua syntax error at line ${line}:${column}: ${detail}`);
    this.name = 'LuaSyntaxError';
  }
}

const LUA_EXTENSIONS = ['.lua'];
const FUNCTION_TYPES = new Set(['function_declaration', 'function_definition']);
const LOOP_TYPES = new Set(['for_statement', 'while_statement', 'repeat_statement']);

/** The names a node assigns (`x = …`, not `local x = …`) anywhere inside it. */
function luaWrittenNames(node: SyntaxNode): Set<string> {
  const names = new Set<string>();
  const visit = (n: SyntaxNode): void => {
    if (n.type === 'assignment_statement' && n.parent?.type !== 'variable_declaration') {
      const targets = n.namedChildren.find((c) => c?.type === 'variable_list')?.namedChildren ?? [];
      for (const t of targets) if (t?.type === 'identifier') names.add(t.text);
    }
    for (const child of n.namedChildren) if (child) visit(child);
  };
  visit(node);
  return names;
}

/** Every identifier in a Lua loop, as the names it may declare: no Lua rule
 *  asks whether a call is the same every pass, so it errs towards too many. */
function luaLoopBinds(node: SyntaxNode): Set<string> {
  const names = new Set<string>();
  const stack: SyntaxNode[] = [node];
  while (stack.length > 0) {
    const n = stack.pop() as SyntaxNode;
    if (n.type === 'identifier') names.add(n.text);
    for (const c of n.namedChildren) if (c) stack.push(c);
  }
  return names;
}

/** The raw root of a parsed Lua AST. */
function rawRoot(ast: AST): SyntaxNode {
  return getRawNode(ast.root);
}

/**
 * Map a shared function entry onto the adapter interface's `FunctionInfo`.
 *
 * @param fn - The Lua function entry.
 * @returns The entry as a `FunctionInfo` (`isExported` = not `local`).
 */
export function luaFunctionInfo(fn: LuaFunctionEntry): FunctionInfo {
  return {
    name: fn.name,
    location: fn.location,
    parameters: fn.parameters.map((name) => ({ name, optional: name === '...' })),
    isAsync: false,
    isExported: !fn.isLocal,
    isMethod: fn.isMethod,
    ...(fn.receiver ? { className: fn.receiver } : {}),
    ...(fn.documentation ? { jsDoc: fn.documentation } : {}),
  };
}

/**
 * The NodePredicates role for Lua, layered under the adapter as the Go and
 * TypeScript adapters layer theirs.
 */
class LuaPredicates {
  // -- Predicates -------------------------------------------------------------

  /** @param _node - Any node. @returns False: Lua has no class construct. */
  isClass(_node: ASTNode): boolean {
    return false;
  }

  /** @param node - A node. @returns True for a function declaration or definition. */
  isFunction(node: ASTNode): boolean {
    return FUNCTION_TYPES.has(node.type);
  }

  /** @param node - A node. @returns True for the colon form `function M:f()`. */
  isMethod(node: ASTNode): boolean {
    if (node.type !== 'function_declaration') return false;
    return getRawNode(node).childForFieldName('name')?.type === 'method_index_expression';
  }

  /** @param node - A node. @returns True for `for`, `while` and `repeat`. */
  isLoop(node: ASTNode): boolean {
    return LOOP_TYPES.has(node.type);
  }

  /**
   * A loop's shape: `for … in ipairs({…})` (or over a table literal) walks a
   * literal; any other generic or numeric `for` walks data; `while` and
   * `repeat` walk nothing.
   *
   * @param node A node.
   * @returns The loop's shape; not-a-loop for anything else.
   */
  callArguments(call: ASTNode): readonly ASTNode[] {
    if (call.type !== 'function_call') return [];
    return listedArguments((call.children ?? []).find((c) => c.type === 'arguments'));
  }

  namespaceBindings(_root: ASTNode): ReadonlySet<string> {
    return new Set();
  }

  /** @param node - Any node. @returns Whether it is a plain `identifier` name reference. */
  isIdentifier(node: ASTNode): boolean {
    return node.type === 'identifier';
  }

  /** Lua's receiver is a named parameter, never a keyword. @returns false. */
  isSelfReference(_node: ASTNode): boolean {
    return false;
  }

  describeLoop(node: ASTNode): LoopShape {
    const n = getRawNode(node);
    if (!LOOP_TYPES.has(n.type)) return NOT_A_LOOP;
    const body = n.namedChildren.find((c) => c?.type === 'block');
    const last = body?.namedChildren.filter((c) => c && c.type !== 'comment').at(-1);
    const endsInExit = last?.type === 'return_statement' || last?.type === 'break_statement';
    const writes = luaWrittenNames(n);
    const binds = luaLoopBinds(n);
    if (n.type !== 'for_statement') return { walks: 'none', endsInExit, writes, binds };
    const generic = n.namedChildren.find((c) => c?.type === 'for_generic_clause');
    const operand = generic?.namedChildren.find((c) => c?.type === 'expression_list')?.namedChildren[0];
    const table = operand?.type === 'function_call'
      ? operand.namedChildren.find((c) => c?.type === 'arguments')?.namedChildren[0]
      : operand;
    return { walks: table?.type === 'table_constructor' ? 'literal' : 'data', endsInExit, writes, binds };
  }

  /** @param node - A node. @returns True for a Lua `string` literal. */
  isStringLiteral(node: ASTNode): boolean {
    return node.type === 'string';
  }

  /** Lua's duplicate-literal arm reads every literal (its own producer). */
  /** No string here is declaration metadata. @returns false. */
  isStringContent(_node: ASTNode): boolean {
    return false;
  }

  localBindingNames(_scope: ASTNode): Set<string> {
    return new Set();
  }

  isMetadataLiteral(_literal: ASTNode): boolean {
    return false;
  }

  isCountedLiteralPosition(_literal: ASTNode): boolean {
    return true;
  }

  /** @param node - A node. @returns True for a `local` variable declaration. */
  isVariableDeclaration(node: ASTNode): boolean {
    return node.type === 'variable_declaration';
  }
}

/**
 * Lua adapter: parse + navigation + function extraction.
 */
export class TreeSitterLuaAdapter extends withShapes(LuaPredicates, LUA_SHAPES) implements LanguageAdapter {
  readonly name = 'lua';
  /** What the shared readers ask of this language's files (../vocabulary.ts). */
  readonly vocabulary = LUA_VOCABULARY;
  /**
   * The Lua files the project's WoW `.toc`/`.xml` loader files list, and the loader files read.
   * @param projectRoot - The project root.
   * @param corpusFiles - Every file of the tree (absolute paths).
   * @returns The loaded files and the loader files (absolute, sorted).
   */
  entryPoints(projectRoot: string, corpusFiles: readonly string[]): { loaded: string[]; manifests: string[] } {
    return readTocLoads(projectRoot, corpusFiles);
  }
  readonly formats = ['lua'] as const;
  readonly fileExtensions = LUA_EXTENSIONS;

  /**
   * The file's function declarations as bindings; Lua's other declarations are not read.
   * @param ast - The parsed file.
   * @param _sourceCode - Unused: names are read from the nodes.
   * @returns One function binding per named declaration.
   */
  declaredBindings(ast: AST, _sourceCode: string): readonly DeclaredBinding[] {
    return functionDeclarationBindings(ast, this, (node) => node.type === 'function_declaration');
  }

  /** @param filePath - Path to test. @returns True for a `.lua` path. */
  supportsFile(filePath: string): boolean {
    return filePath.toLowerCase().endsWith('.lua');
  }

  /**
   * Parse a Lua chunk.
   *
   * @param filePath - The file's path (recorded on the AST and the error).
   * @param content - The Lua source.
   * @returns The AST; throws {@link LuaSyntaxError} when the chunk does not compile.
   */
  async parse(filePath: string, content: string): Promise<AST> {
    const tree = await parseWithRecovery('lua', false, content);
    if (!tree) throw new Error(`Failed to parse Lua file: ${filePath}`);
    // One plain copy of the parse; the WASM tree is freed at once.
    const syntax = plainTree(tree, content);
    tree.delete();
    const site = firstLuaSyntaxError(syntax);
    if (site) throw new LuaSyntaxError(filePath, site.line, site.column, site.message);
    return {
      root: toASTNode(syntax, undefined, 'lua'),
      language: 'lua',
      filePath,
      errors: [],
      dispose: () => {},
    };
  }

  /**
   * Parse synchronously with the grammar this file's extension selects.
   *
   * @param filePath - The file's path.
   * @param content - The source text.
   * @returns The AST (syntax errors recorded on it), or null when the parser yields no tree.
   */
  parseSync(filePath: string, content: string): AST | null {
    return parseSyncWithGrammar('lua', filePath, content);
  }

  // -- Navigation -------------------------------------------------------------

  /** @param ast - The tree. @param pattern - The match. @returns Every node matching `pattern`, pre-order. */
  findNodes(ast: AST, pattern: NodePattern): ASTNode[] {
    const out: ASTNode[] = [];
    walkASTNodes(ast.root, (n) => { if (this.matches(n, pattern)) out.push(n); });
    return out;
  }

  /** @param node - A node. @returns Its parent, or null at the root. */
  getParent(node: ASTNode): ASTNode | null {
    return node.parent ?? null;
  }

  /** @param node - A node. @returns Its children. */
  getChildren(node: ASTNode): ASTNode[] {
    return node.children ?? [];
  }

  /** @param node - A node. @returns Its tree-sitter-lua type. */
  getNodeType(node: ASTNode): string {
    return node.type;
  }

  /** @param node - A node. @param sourceCode - The file source. @returns The node's text. */
  getNodeText(node: ASTNode, sourceCode: string): string {
    return sourceCode.slice(node.range[0], node.range[1]);
  }

  /**
   * @param node - A function declaration or variable node.
   * @returns Its storage path (`f`, `M.f`, `M:f`), or null when it has none.
   */
  getNodeName(node: ASTNode): string | null {
    const raw = getRawNode(node);
    if (raw.type === 'function_declaration') return luaVariablePath(raw.childForFieldName('name'));
    return luaVariablePath(raw);
  }

  private matches(node: ASTNode, pattern: NodePattern): boolean {
    if (pattern.type !== undefined) {
      const types = Array.isArray(pattern.type) ? pattern.type : [pattern.type];
      if (!types.includes(node.type)) return false;
    }
    if (pattern.name !== undefined) {
      const name = this.getNodeName(node);
      if (name === null) return false;
      if (typeof pattern.name === 'string' ? name !== pattern.name : !pattern.name.test(name)) return false;
    }
    if (pattern.hasChild && !(node.children ?? []).some((c) => this.matches(c, pattern.hasChild!))) return false;
    if (pattern.hasParent && !(node.parent && this.matches(node.parent, pattern.hasParent))) return false;
    if (pattern.custom && !pattern.custom(node)) return false;
    return true;
  }

  // -- Extraction -------------------------------------------------------------

  /** @param ast - The tree. @returns Every named function, under its qualified name. */
  extractFunctions(ast: AST): FunctionInfo[] {
    return collectLuaFunctions(rawRoot(ast)).map(luaFunctionInfo);
  }

  /**
   * A Lua function's parameters by name, in order; Lua declares no types, and
   * only the vararg `...` is optional.
   *
   * @param fn - A function declaration or definition node.
   * @returns The parameters, or nothing for a node without a parameter list.
   */
  functionParameters(fn: ASTNode): ParameterInfo[] {
    const list = getRawNode(fn).childForFieldName('parameters');
    return (list?.namedChildren ?? [])
      .filter((p): p is SyntaxNode => p !== null)
      .map((p) => ({ name: p.text, optional: p.type === 'vararg_expression' }));
  }

  /**
   * A Lua function's largest top-level blocks.
   *
   * @param fn - A function declaration or definition node.
   * @returns The blocks, or nothing when no block dominates.
   */
  functionBlocks(fn: ASTNode): FunctionBlock[] {
    return functionBlocksOf(fn, LUA_BLOCKS);
  }

  /** Lua has no class construct (tables + metatables are runtime convention). */
  extractClasses(_ast: AST): ClassInfo[] {
    return [];
  }

  /**
   * Every `require("x")` with a literal module name, as an import of `x`. A
   * computed `require(name)` names no module and is not returned; `.toc` loading
   * and resolution live in `luaModules.ts`.
   *
   * @param ast - The tree.
   * @returns One import per literal `require`, in source order.
   */
  extractImports(ast: AST): ImportInfo[] {
    return readLuaModule(rawRoot(ast)).requires.map((r) => ({
      source: r.specifier,
      specifiers: [],
      location: { start: { line: r.line, column: 1 }, end: { line: r.line, column: 1 } },
    }));
  }

  /** No export statement in Lua; a module's surface is the table it returns or stores. */
  extractExports(_ast: AST): ExportInfo[] {
    return [];
  }

  // -- Analysis -----------------------------------------------------------------

  /** @param node - A function node. @returns Its `---` documentation, or null. */
  getDocumentation(node: ASTNode): string | null {
    const raw = getRawNode(node);
    if (!FUNCTION_TYPES.has(raw.type)) return null;
    return luaDocumentation(luaDocAnchor(raw))?.text ?? null;
  }

  /** @param node - A function node. @returns Its cyclomatic complexity (1 for a non-function). */
  getComplexity(node: ASTNode): number {
    const raw = getRawNode(node);
    return FUNCTION_TYPES.has(raw.type) ? luaComplexity(raw) : 1;
  }
}
