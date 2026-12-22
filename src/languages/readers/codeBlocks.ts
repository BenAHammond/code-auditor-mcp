/**
 * Spec 68 §3.2 — the per-file `code-block` producer.
 *
 * Projects the block/fragment extraction half of `UniversalDRYAnalyzer` onto one
 * serializable fact. The fact is a union of two element shapes — a *block*
 * (function/class/method/control-flow span, with its normalized hash and
 * structural skeleton pre-computed) and a *fragment* (an object literal's field
 * names or a call chain's method names) — so the three DRY rules
 * (`dry/duplicate`, `dry/structural-similarity`, `dry/similar-expression`) read
 * plain data and never the AST.
 *
 * The producer is a *pure projection*: it runs the legacy walk and computes the
 * hash/skeleton with the default normalization (comments/whitespace ignored),
 * but it applies **no threshold** and **no dedup**. `minLineThreshold`,
 * `similarityThreshold`, `minShapeNames`, `excludePatterns`, the two
 * check-gates, the fluent-chain exclusion and both dedup passes are the rules'
 * — re-applied in `dry.ts` over the projected data, in the exact legacy order
 * (filter → dedupe → compare). That keeps the tree's only job "project the raw
 * blocks and fragments before it dies", and keeps every configurable decision a
 * pure-data decision the rule can reproduce.
 */

import type { ReaderFile } from '../readerFile.js';
import * as crypto from 'crypto';
import type { AST, LanguageAdapter, ASTNode } from '../types.js';
import { buildLocationIndex, locationKey } from '../locationIndex.js';
import type { CodeBlockFact } from '../../facts/codeBlocks.js';
import { buildGoImportMap } from '../go/goResolution.js';
import { isPackageSpecifier } from '../typescript/moduleSpecifier.js';
import path from 'node:path';
import { nearestTsconfigAliases, isTsconfigPathsAlias } from '../../graph/importClassification.js';

// ── Normalization (re-homed verbatim; the default ignore flags are fixed) ──
// `ignoreComments` / `ignoreWhitespace` are internal normalization knobs, not
// the DRY rules' declared threshold surface (`minLineThreshold` /
// `similarityThreshold` / `minShapeNames`), so they are pinned at their
// DEFAULT_DRY_CONFIG values (true) here — the same values the legacy
// default-merged analyzer used before any user override.

/** Reserved words left intact by `normalizeStructure` — hoisted so the replace
 *  callback does not re-allocate a 70-entry Set for every identifier match. */
const STRUCTURE_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue',
  'return', 'throw', 'try', 'catch', 'finally', 'new', 'delete', 'typeof',
  'instanceof', 'in', 'of', 'class', 'extends', 'super', 'this', 'function',
  'const', 'let', 'var', 'async', 'await', 'yield', 'import', 'export',
  'default', 'from', 'as', 'static', 'get', 'set', 'enum', 'type', 'interface',
  'implements', 'abstract', 'public', 'private', 'protected', 'readonly',
  'ID', 'LIT',
]);

/**
 * Normalize code to its token-kind sequence.
 * Identifiers → ID, string/number/regex literals → LIT.
 * @param code - The (whitespace/comment-normalized) code text.
 * @returns Its structural skeleton.
 */
export function normalizeStructure(code: string): string {
  let normalized = code;

  // Template expressions: strip dynamic parts for structural matching
  normalized = normalized.replace(/\$\{[^}]*\}/g, 'ID');

  // String literals (single, double, backtick) → LIT
  normalized = normalized.replace(/(['"`])\1/g, 'LIT'); // empty strings
  normalized = normalized.replace(/`[^`]*`/g, 'LIT');
  normalized = normalized.replace(/'[^']*'/g, 'LIT');
  normalized = normalized.replace(/"[^"]*"/g, 'LIT');

  // Numeric literals → LIT
  normalized = normalized.replace(/\b\d+\.?\d*\b/g, 'LIT');

  // Regex literals → LIT (approximate — /pattern/flags)
  normalized = normalized.replace(/\/[^/*][^/]*\/[gimsuy]*/g, 'LIT');

  // Boolean/null literals
  normalized = normalized.replace(/\b(true|false|null|undefined)\b/g, 'LIT');

  // Identifiers → ID (after literals so we don't replace inside strings)
  // Match camelCase, PascalCase, snake_case, dollar-prefixed, underscore-prefixed
  normalized = normalized.replace(/\b[a-zA-Z_$][a-zA-Z0-9_$]*\b/g, (match) => {
    if (STRUCTURE_KEYWORDS.has(match)) return match;
    return 'ID';
  });

  return normalized;
}

/** Normalize code for comparison — default ignore flags (whitespace + comments). */
function normalizeCode(code: string): string {
  let normalized = code;
  // ignoreWhitespace
  normalized = normalized.split('\n').map((line) => line.trim()).filter((line) => line.length > 0).join('\n');
  // ignoreComments
  normalized = normalized.replace(/\/\/.*$/gm, '');
  normalized = normalized.replace(/\/\*[\s\S]*?\*\//g, '');
  return normalized;
}

/** Hash code for comparison. */
function hashCode(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** Count lines in text (non-blank). */
function countLines(text: string): number {
  return text.split('\n').filter((line) => line.trim().length > 0).length;
}

/** Walk the AST depth-first, invoking the callback on every node. */
function walkAST(node: ASTNode, callback: (node: ASTNode) => void): void {
  callback(node);
  if (node.children) {
    for (const child of node.children) {
      walkAST(child, callback);
    }
  }
}

/** True for a block-like node type (if/for/while/switch/try). */
function isSignificantBlockType(type: string): boolean {
  const blockTypes = new Set([
    'if_statement', 'for_statement', 'for_in_statement',
    'while_statement', 'do_statement', 'switch_statement', 'try_statement',
    // Go's switch forms and select
    'expression_switch_statement', 'type_switch_statement', 'select_statement',
  ]);
  return blockTypes.has(type);
}

// ── Blocks ────────────────────────────────────────────────────────────────────

/** Bundle of inputs threaded through the block/fragment extraction. */
interface BlockContext {
  /** The file's path (its tsconfig decides which bare specifiers are aliases). */
  file: string;
  ast: AST;
  adapter: LanguageAdapter;
  sourceCode: string;
}

/** Build a block fact from a node (raw text + pre-computed hash/skeleton). */
function createCodeBlock(ctx: BlockContext, node: ASTNode): CodeBlockFact | null {
  const text = ctx.adapter.getNodeText(node, ctx.sourceCode);
  if (!text) return null;

  const normalizedText = normalizeCode(text);
  const lineCount = countLines(text);
  const structuralSkeleton = normalizeStructure(normalizedText);

  return {
    kind: 'block',
    file: ctx.ast.filePath,
    start: node.location.start,
    end: node.location.end,
    text,
    hash: hashCode(normalizedText),
    structuralSkeleton,
    nodeType: node.type,
    lineCount,
  };
}

/** Look up the node at `location` in the pre-built index, build its block, and
 *  append it. */
function collectBlock(
  ctx: BlockContext,
  index: Map<string, ASTNode>,
  location: { line: number; column: number },
  blocks: CodeBlockFact[],
): void {
  const node = index.get(locationKey(location));
  if (!node) return;
  const block = createCodeBlock(ctx, node);
  if (block) blocks.push(block);
}

/** Node types that declare a type rather than hold code (Go `type X struct{…}`). */
const TYPE_DECLARATION_NODES = new Set(['type_declaration', 'type_spec']);

/** True when the node at `location` is a type declaration, not a code body. */
function isTypeDeclarationAt(index: Map<string, ASTNode>, location: { line: number; column: number }): boolean {
  const node = index.get(locationKey(location));
  return node !== undefined && TYPE_DECLARATION_NODES.has(node.type);
}

/** Extract all code blocks from an AST: functions, classes + methods, control-flow. */
function extractBlocks(ctx: BlockContext): CodeBlockFact[] {
  const blocks: CodeBlockFact[] = [];
  // `true` skips the whole-file wrapper: the block producer's legacy search
  // started from `root.children`, never the root (see locationIndex.ts).
  const index = buildLocationIndex(ctx.ast.root, true);

  for (const func of ctx.adapter.extractFunctions(ctx.ast)) {
    collectBlock(ctx, index, func.location.start, blocks);
  }

  const classes = ctx.adapter.extractClasses(ctx.ast);
  for (const cls of classes) {
    // A Go struct is a type declaration — a field list, not code — so it is
    // not a block: two declarations of different fields share one shape.
    if (!isTypeDeclarationAt(index, cls.location.start)) collectBlock(ctx, index, cls.location.start, blocks);
    for (const method of cls.methods) {
      collectBlock(ctx, index, method.location.start, blocks);
    }
  }

  walkAST(ctx.ast.root, (node) => {
    if (isSignificantBlockType(node.type)) {
      collectBlock(ctx, index, node.location.start, blocks);
    }
  });

  return blocks;
}

// ── Shape fragments ──────────────────────────────────────────────────────────

/** Strip one layer of quotes from a string-literal object key. */
function bareKeyName(key: ASTNode, getText: (node: ASTNode) => string): string {
  let t = getText(key).trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    t = t.slice(1, -1);
  }
  return t;
}

/** tree-sitter node types of a plain TypeScript/JavaScript literal value. */
const PLAIN_LITERALS = new Set(['string', 'template_string', 'number', 'true', 'false', 'null', 'undefined']);

/** A TypeScript object literal's fields whose value is a plain literal, by field name (`{ id: 1 }` → `{ id: '1' }`). */
function objectLiteralValues(node: ASTNode, getText: (n: ASTNode) => string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const child of node.children ?? []) {
    if (child.type !== 'pair') continue;
    const key = child.children?.[0];
    const value = child.children?.[child.children.length - 1];
    const name = key ? bareKeyName(key, getText) : '';
    if (name && value && value !== key && PLAIN_LITERALS.has(value.type)) values[name] = getText(value).trim();
  }
  return values;
}

/** Field names of an object literal, in source order (`{ a: 1 }` and `{ a }`),
 *  or of a Go struct literal's body (`literal_value` of `{ A: 1, B: 2 }`). */
function objectFieldNames(node: ASTNode, getText: (n: ASTNode) => string): string[] {
  const names: string[] = [];
  for (const child of node.children ?? []) {
    if (child.type === 'keyed_element') {
      const key = child.children?.[0];
      const name = key ? bareKeyName(key, getText) : '';
      if (name) names.push(name);
    } else if (child.type === 'pair') {
      const key = child.children?.[0];
      if (key) {
        const name = bareKeyName(key, getText);
        if (name) names.push(name);
      }
    } else if (child.type === 'shorthand_property_identifier') {
      const name = getText(child).trim();
      if (name) names.push(name);
    }
  }
  return names;
}

/**
 * A Go struct literal assigned to a name — `cfg := Config{A: 1}`, `cfg = &Config{…}`,
 * `var cfg = Config{…}` — as its target and its `literal_value` body (whose
 * `keyed_element`s are the field names). Null for anything else.
 */
function goAssignedStructLiteral(node: ASTNode): { target: ASTNode; body: ASTNode; type?: ASTNode } | null {
  if (node.type !== 'short_var_declaration' && node.type !== 'assignment_statement' && node.type !== 'var_spec') {
    return null;
  }
  const children = node.children ?? [];
  const target = children[0];
  const values = children[children.length - 1];
  if (!target || !values || values === target) return null;
  // One value only: `a, b := X{}, Y{}` has no single target to compare by.
  const valueList = values.type === 'expression_list' ? values.children ?? [] : [values];
  if (valueList.length !== 1) return null;
  let value: ASTNode | undefined = valueList[0];
  if (value?.type === 'unary_expression') value = value.children?.[value.children.length - 1];
  if (value?.type !== 'composite_literal') return null;
  const body = value.children?.find((c) => c.type === 'literal_value');
  if (!body) return null;
  const type = value.children?.[0];
  return { target, body, type: type && GO_NAMED_TYPES.has(type.type) ? type : undefined };
}

/** tree-sitter-go type nodes that name a declared type (not `map[K]V` or an
 *  anonymous `struct{…}`, whose fields are spelled out at the literal). */
const GO_NAMED_TYPES = new Set(['type_identifier', 'qualified_type', 'generic_type']);

/** A Go literal body's `Field=value` pairs, in source order. */
function goKeyedPairs(body: ASTNode, getText: (n: ASTNode) => string): string[] {
  const pairs: string[] = [];
  for (const child of body.children ?? []) {
    if (child.type !== 'keyed_element') continue;
    const key = child.children?.[0];
    const value = child.children?.[child.children.length - 1];
    if (!key || !value || value === key) continue;
    pairs.push(`${getText(key).trim()}=${getText(value).replace(/\s+/g, ' ').trim()}`);
  }
  return pairs;
}

/** The name a call chain starts from (`log` in `log.Ctx(ctx).Error()`), or
 *  null when it starts from anything but a plain identifier. */
function callChainRoot(node: ASTNode, getText: (n: ASTNode) => string): string | null {
  let current: ASTNode | undefined = node;
  while (current && (current.type === 'call_expression'
    || current.type === 'member_expression' || current.type === 'selector_expression')) {
    current = current.children?.[0];
  }
  return current && current.type === 'identifier' ? getText(current).trim() : null;
}

/** The names this file binds to an imported package — a Go import's package
 *  name, or a TypeScript/JavaScript binding from a package specifier (not a
 *  relative path or an alias like `@/lib/db`, which is the project's own code).
 *  A chain starting at one of these is that package's API. */
function libraryBindings(ctx: BlockContext): ReadonlySet<string> {
  const ownBindings = LIBRARY_BINDING_READERS[ctx.adapter.name];
  if (ownBindings) return ownBindings(ctx);
  const names = new Set<string>();
  const aliases = nearestTsconfigAliases(path.dirname(ctx.file));
  for (const imp of ctx.adapter.extractImports(ctx.ast)) {
    // A tsconfig `paths` alias can be a valid package name (`components/store`);
    // the project's tsconfig, not the name's shape, says it is project code.
    if (!isPackageSpecifier(imp.source) || isTsconfigPathsAlias(imp.source, aliases)) continue;
    for (const s of imp.specifiers) names.add(s.alias ?? s.name);
  }
  return names;
}

/** Method names of a fluent call chain, in call order ([] for a bare call). */
function callChainMethodNames(node: ASTNode, getText: (n: ASTNode) => string): string[] {
  const names: string[] = [];
  let current: ASTNode | undefined = node;
  while (current && current.type === 'call_expression') {
    const callee: ASTNode | undefined = current.children?.[0];
    if (!callee) break;
    if (callee.type === 'member_expression' || callee.type === 'selector_expression') {
      // TypeScript `a.b()` names the property; Go `a.B()` names the field.
      const prop: ASTNode | undefined = callee.children?.find(
        (c) => c.type === 'property_identifier' || c.type === 'field_identifier',
      );
      if (!prop) break;
      names.push(getText(prop).trim());
      current = callee.children?.[0];
    } else if (callee.type === 'call_expression') {
      current = callee; // curried/IIFE — skip the anonymous level, keep walking
    } else {
      break; // bare identifier callee — end of the chain
    }
  }
  return names.reverse();
}

/**
 * Extract shape fragments (object literals + call chains) from the AST, with no
 * threshold filter and no dedup — both are the rule's. Object literals are only
 * collected as the *direct value* of a declaration or assignment and carry that
 * target; chains carry their method-name sequence.
 */
function extractFragments(ctx: BlockContext): CodeBlockFact[] {
  const fragments: CodeBlockFact[] = [];
  const getText = (node: ASTNode): string => ctx.adapter.getNodeText(node, ctx.sourceCode);
  let libraries: ReadonlySet<string> | undefined;

  const collectObject = (node: ASTNode, target: string, literalType?: ASTNode): void => {
    const names = literalType ? goKeyedPairs(node, getText) : objectFieldNames(node, getText);
    fragments.push({
      kind: 'fragment',
      file: ctx.ast.filePath,
      start: node.location.start,
      end: node.location.end,
      fragmentKind: 'object',
      target,
      names,
      ...(literalType ? { literalType: getText(literalType).trim() } : {}),
      // A TypeScript reassignment must match the target's type, so two literals
      // for one target share their keys by type; a Go map's keys are free.
      ...(node.type === 'object' ? { literalValues: objectLiteralValues(node, getText) } : {}),
      text: getText(node),
    });
  };

  walkAST(ctx.ast.root, (node) => {
    const goTarget = goAssignedStructLiteral(node);
    if (goTarget) {
      collectObject(goTarget.body, getText(goTarget.target), goTarget.type);
      return;
    }
    if (node.type === 'variable_declarator') {
      // `const name: T = value` — target is the declarator name, value the last child.
      const name = node.children?.[0];
      const value = node.children?.[node.children.length - 1];
      if (name && value?.type === 'object') collectObject(value, getText(name));
    } else if (node.type === 'assignment_expression') {
      // `target = value` — target is the left-hand side, value the last child.
      const left = node.children?.[0];
      const value = node.children?.[node.children.length - 1];
      if (left && value?.type === 'object') collectObject(value, getText(left));
    } else if (node.type === 'call_expression') {
      const names = callChainMethodNames(node, getText);
      const root = callChainRoot(node, getText);
      libraries ??= libraryBindings(ctx);
      fragments.push({
        kind: 'fragment',
        file: ctx.ast.filePath,
        start: node.location.start,
        end: node.location.end,
        fragmentKind: 'chain',
        names,
        rootsAtLibrary: root !== null && libraries.has(root),
        text: getText(node),
      });
    }
  });

  return fragments;
}

// ── Entry point ───────────────────────────────────────────────────────────────

/** One file's code blocks + shape fragments, as a single `code-block` fact. */
export function extractCodeBlocks(file: ReaderFile): CodeBlockFact[] {
  const ctx: BlockContext = { file: file.file, ast: file.ast, adapter: file.adapter, sourceCode: file.source };
  return [...extractBlocks(ctx), ...extractFragments(ctx)];
}

/** Languages whose library bindings are read their own way (Go: every imported package name). */
const LIBRARY_BINDING_READERS: Readonly<Record<string, (ctx: BlockContext) => ReadonlySet<string>>> = {
  go: (ctx) => new Set(buildGoImportMap(ctx.ast, ctx.adapter).keys()),
};
