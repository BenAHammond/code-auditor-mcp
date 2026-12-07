/**
 * Lua language adapter over the tree-sitter-lua WASM grammar
 * (`@tree-sitter-grammars/tree-sitter-lua`, pinned in package.json).
 *
 * Scope: parsing, navigation, and the function surface (qualified names,
 * `---` documentation, complexity) that indexing and search read. Lua has no
 * classes, interfaces or import/export statements; `extractClasses`,
 * `extractImports` and `extractExports` return nothing. Module structure in Lua
 * is runtime convention — `require("x")`, a WoW addon's `.toc` load order and
 * its shared `local _, ns = ...` namespace table — and belongs to a module-graph
 * reader built on top of this adapter, not to the syntax layer.
 *
 * Syntax errors: a Lua chunk with a syntax error does not load at all (the
 * compiler rejects the whole chunk), and tree-sitter-lua's recovery typically
 * folds the remainder of the chunk into one ERROR node, so a partial tree is not
 * evidence of the file's code. `parse()` therefore throws {@link LuaSyntaxError}
 * naming the first error's line and column; the pipeline records that file as
 * `parse failed` (with the message) and analyzes every other file.
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';
import { parseWithRecovery } from '../tree-sitter/parser.js';
import { toASTNode } from '../tree-sitter/converter.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import type {
  AST,
  ASTNode,
  ClassInfo,
  ExportInfo,
  FunctionInfo,
  ImportInfo,
  LanguageAdapter,
  NodePattern,
} from '../types.js';
import {
  collectLuaFunctions,
  firstLuaSyntaxError,
  luaComplexity,
  luaDocAnchor,
  luaDocumentation,
  luaVariablePath,
  type LuaFunctionEntry,
} from './luaSyntax.js';

/** Thrown by {@link TreeSitterLuaAdapter.parse} for a chunk that does not compile. */
export class LuaSyntaxError extends Error {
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

/** The raw root of a parsed Lua AST. */
function rawRoot(ast: AST): TreeSitterNode {
  return getRawNode(ast.root);
}

/** Map a shared function entry onto the adapter interface's `FunctionInfo`. */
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
 * Lua adapter: parse + navigation + function extraction.
 */
export class TreeSitterLuaAdapter implements LanguageAdapter {
  readonly name = 'lua';
  readonly fileExtensions = LUA_EXTENSIONS;

  supportsFile(filePath: string): boolean {
    return filePath.toLowerCase().endsWith('.lua');
  }

  async parse(filePath: string, content: string): Promise<AST> {
    const tree = await parseWithRecovery('lua', false, content);
    if (!tree) throw new Error(`Failed to parse Lua file: ${filePath}`);
    const site = firstLuaSyntaxError(tree.rootNode);
    if (site) {
      tree.delete();
      throw new LuaSyntaxError(filePath, site.line, site.column, site.message);
    }
    return {
      root: toASTNode(tree.rootNode, undefined, 'lua'),
      language: 'lua',
      filePath,
      errors: [],
      dispose: () => tree.delete(),
    };
  }

  // -- Navigation -------------------------------------------------------------

  findNodes(ast: AST, pattern: NodePattern): ASTNode[] {
    const out: ASTNode[] = [];
    const walk = (n: ASTNode): void => {
      if (this.matches(n, pattern)) out.push(n);
      for (const c of n.children ?? []) walk(c);
    };
    walk(ast.root);
    return out;
  }

  getParent(node: ASTNode): ASTNode | null {
    return node.parent ?? null;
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

  extractFunctions(ast: AST): FunctionInfo[] {
    return collectLuaFunctions(rawRoot(ast)).map(luaFunctionInfo);
  }

  /** Lua has no class construct (tables + metatables are runtime convention). */
  extractClasses(_ast: AST): ClassInfo[] {
    return [];
  }

  /** No import statement in Lua; `require`/`.toc` resolution is a module-graph concern. */
  extractImports(_ast: AST): ImportInfo[] {
    return [];
  }

  /** No export statement in Lua; a module's surface is the table it returns or stores. */
  extractExports(_ast: AST): ExportInfo[] {
    return [];
  }

  // -- Predicates -------------------------------------------------------------

  isClass(_node: ASTNode): boolean {
    return false;
  }

  isFunction(node: ASTNode): boolean {
    return FUNCTION_TYPES.has(node.type);
  }

  isMethod(node: ASTNode): boolean {
    if (node.type !== 'function_declaration') return false;
    return getRawNode(node).childForFieldName('name')?.type === 'method_index_expression';
  }

  isLoop(node: ASTNode): boolean {
    return LOOP_TYPES.has(node.type);
  }

  isVariableDeclaration(node: ASTNode): boolean {
    return node.type === 'variable_declaration';
  }

  // -- Analysis -----------------------------------------------------------------

  getDocumentation(node: ASTNode): string | null {
    const raw = getRawNode(node);
    if (!FUNCTION_TYPES.has(raw.type)) return null;
    return luaDocumentation(luaDocAnchor(raw))?.text ?? null;
  }

  getComplexity(node: ASTNode): number {
    const raw = getRawNode(node);
    return FUNCTION_TYPES.has(raw.type) ? luaComplexity(raw) : 1;
  }
}
