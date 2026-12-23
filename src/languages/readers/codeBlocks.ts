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
import type { AST, LanguageAdapter, ASTNode, RecordParts } from '../types.js';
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

/** True when the node at `location` is a type declaration, not a code body. */
function isTypeDeclarationAt(index: Map<string, ASTNode>, location: { line: number; column: number }, adapter: LanguageAdapter): boolean {
  const node = index.get(locationKey(location));
  return node !== undefined && adapter.isTypeDeclaration(node);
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
    if (!isTypeDeclarationAt(index, cls.location.start, ctx.adapter)) collectBlock(ctx, index, cls.location.start, blocks);
    for (const method of cls.methods) {
      collectBlock(ctx, index, method.location.start, blocks);
    }
  }

  walkAST(ctx.ast.root, (node) => {
    if (ctx.adapter.isControlBlock(node)) {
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

/** A record's entry keys with one layer of quotes stripped, in source order;
 *  methods (entries without a value) are not fields. */
function recordFieldNames(record: RecordParts, getText: (n: ASTNode) => string): string[] {
  return record.entries.filter((e) => e.value).map((e) => bareKeyName(e.key, getText)).filter(Boolean);
}

/** A record's `Field=value` pairs, in source order (a typed literal names its fields by its type). */
function recordKeyedPairs(record: RecordParts, getText: (n: ASTNode) => string): string[] {
  return record.entries
    .filter((e) => e.value && e.value !== e.key)
    .map((e) => `${getText(e.key).trim()}=${getText(e.value as ASTNode).replace(/\s+/g, ' ').trim()}`);
}

/** A record's fields whose value is a plain literal, by field name (`{ id: 1 }` → `{ id: '1' }`). */
function recordLiteralValues(record: RecordParts, adapter: LanguageAdapter, getText: (n: ASTNode) => string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const { key, value } of record.entries) {
    const name = bareKeyName(key, getText);
    if (name && value && value !== key && adapter.isPlainLiteral(value)) values[name] = getText(value).trim();
  }
  return values;
}

/** The name a call chain starts from (`log` in `log.Ctx(ctx).Error()`), or
 *  null when it starts from anything but a plain identifier. */
function callChainRoot(node: ASTNode, adapter: LanguageAdapter, getText: (n: ASTNode) => string): string | null {
  let current: ASTNode | null = node;
  while (current) {
    const call = adapter.callTarget(current);
    if (call) { current = call.callee; continue; }
    const member = adapter.memberAccess(current);
    if (member) { current = member.object; continue; }
    break;
  }
  return current && adapter.isIdentifier(current) ? getText(current).trim() : null;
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
function callChainMethodNames(node: ASTNode, adapter: LanguageAdapter): string[] {
  const names: string[] = [];
  let current: ASTNode | null = node;
  while (current) {
    const call = adapter.callTarget(current);
    if (!call?.callee) break;
    if (call.receiver) {
      // `a.b()` names `b`, `a.B()` names `B`: the called member.
      if (!call.name) break;
      names.push(call.name);
      current = call.receiver;
    } else if (adapter.callTarget(call.callee)) {
      current = call.callee; // curried/IIFE — skip the anonymous level, keep walking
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

  const collectObject = (record: RecordParts, target: string): void => {
    const node = record.body;
    const literalType = record.namedType;
    fragments.push({
      kind: 'fragment',
      file: ctx.ast.filePath,
      start: node.location.start,
      end: node.location.end,
      fragmentKind: 'object',
      target,
      names: literalType ? recordKeyedPairs(record, getText) : recordFieldNames(record, getText),
      ...(literalType ? { literalType: getText(literalType).trim() } : {}),
      // A literal that takes its target's type (a TypeScript object) must match
      // it, so two literals for one target share their keys by type; a literal
      // that states its own type (a Go map or struct) is free.
      ...(!record.typed ? { literalValues: recordLiteralValues(record, ctx.adapter, getText) } : {}),
      text: getText(node),
    });
  };

  walkAST(ctx.ast.root, (node) => {
    const assignment = ctx.adapter.assignmentParts(node);
    if (assignment) {
      // Only a single target given a single record literal is collected (`a, b := X{}, Y{}` has no one target).
      const record = assignment.targets.length === 1 && assignment.values.length === 1
        ? ctx.adapter.recordParts(assignment.values[0])
        : null;
      if (record) collectObject(record, getText(assignment.targets[0]));
    } else if (ctx.adapter.callTarget(node)) {
      const names = callChainMethodNames(node, ctx.adapter);
      const root = callChainRoot(node, ctx.adapter, getText);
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
