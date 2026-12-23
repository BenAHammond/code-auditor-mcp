/**
 * Spec 68 §3.2 — the `file-symbols` producer's extraction.
 *
 * This is where the SOLID analyzer's per-file AST walking *used* to happen. It
 * folds `adapter.extractFunctions` / `extractClasses` / `extractInterfaces`
 * into a serializable `FileSymbols` per symbol, pre-computing every metric a
 * symbol-level rule needs (complexity, concern groups, line/param counts, the
 * open-closed `instanceof` targets, the LSP `throws` signal). The tree dies
 * with the file; `analyze` sees only these plain-data records.
 *
 * This is a temporary re-homing of the SOLID analyzer's private helpers
 * (`findNodeByLocation`, `methodThrows`, …). They live in
 * `UniversalSOLIDAnalyzer.ts` today and are deleted with that analyzer in §15;
 * importing them across the phase boundary would couple the new pipeline to a
 * class that is about to be removed, so they are re-declared here instead.
 */

import { lineCommentAbove } from '../lineCommentAbove.js';
import type { ReaderFile } from '../readerFile.js';
import type { FileSymbols, FileFunctionSymbol, FileClassSymbol } from '../../facts/symbols.js';
import type { ASTNode, ClassInfo, FunctionInfo, LanguageAdapter, ParameterInfo } from '../types.js';
import { walkAST } from '../adapterBridge.js';
import { largestBlocks } from './functionBlocks.js';
import { GO_FILE_SYMBOL_SYNTAX } from '../go/fileSymbolSyntax.js';
import { TS_FILE_SYMBOL_SYNTAX } from '../typescript/fileSymbolSyntax.js';
import { baseTypeName } from '../typeName.js';
import { findNodeByLocation, findNodeOfKindByLocation } from '../locationIndex.js';
import { detectFunctionConcerns, delegationTestFor, votingConcerns, CONCERN_LABELS, packageResolverFor, type PackageResolver } from './functionConcerns.js';


/**
 * A function's counted parameters: every parameter except the ones its
 * language passes as ambient scope (`LanguageAdapter.isAmbientParameter`:
 * Go's `context.Context`, TypeScript's `this`).
 *
 * @param parameters - The extracted parameters.
 * @param adapter - The file's language adapter.
 * @returns The count and names the size and documentation rules read, and the
 *   names of the ambient parameters left out of them.
 */
function parameterReadings(
  parameters: readonly ParameterInfo[],
  adapter: LanguageAdapter,
): { parameterCount: number; parameterNames: string[]; ambientParameterNames?: string[] } {
  const counted = parameters.filter((p) => !adapter.isAmbientParameter?.(p));
  const ambient = parameters.filter((p) => adapter.isAmbientParameter?.(p)).map((p) => p.name);
  return {
    parameterCount: counted.length,
    parameterNames: counted.map((p) => p.name),
    ...(ambient.length > 0 ? { ambientParameterNames: ambient } : {}),
  };
}
/**
 * Whether a name is bound in the file, so an `instanceof` against it tests a
 * type the code defines or brings in: an import binding (named, default or
 * namespace) or a declaration in the file. A name bound nowhere is an ambient
 * global (`HTMLInputElement`, `TypeError`, `Response`): a platform check, not
 * an extensibility (OCP) signal. The file's own bindings decide, not a list of
 * platform names that could never be complete.
 *
 * @param file - The parsed file.
 * @returns A test for one name.
 */
function boundInFile(file: ReaderFile): (name: string) => boolean {
  let imported: Set<string> | null = null;
  return (name) => {
    imported ??= new Set(file.adapter.extractImports(file.ast).flatMap((i) => i.specifiers.map((s) => s.alias ?? s.name)));
    if (imported.has(name)) return true;
    const escaped = name.replace(/\$/g, '\\$');
    const word = `(?<![\\w$.])${escaped}(?![\\w$])`;
    return new RegExp(`\\b(?:class|function|const|let|var|enum)\\s+${escaped}(?![\\w$])`).test(file.source)
      // A destructured binding: `const { KnexTimeoutError } = require('…')`, over any number of lines.
      || new RegExp(`\\b(?:const|let|var)\\s*[{[][^}\\]]*${word}[^}\\]]*[}\\]]\\s*=`).test(file.source);
  };
}

/**
 * Extract every symbol (function / class / interface) from one parsed file.
 *
 * @param file - The parsed file whose symbols are projected.
 * @returns The file's functions, classes, and interfaces as plain-data symbols.
 */
export function extractFileSymbols(file: ReaderFile): FileSymbols[] {
  const { ast, adapter, source } = file;
  const symbols: FileSymbols[] = [];
  const packageOf = packageResolverFor(adapter.extractImports(ast));

  const interfaces = adapter.extractInterfaces ? adapter.extractInterfaces(ast) : [];
  const interfaceNames = new Set(interfaces.map((i) => i.name));

  const classes = adapter.extractClasses(ast);
  for (const cls of classes) {
    symbols.push(extractClass(file, cls, packageOf, interfaceNames));
  }
  const classesHere = new Set(classes.map((c) => c.name));

  for (const iface of interfaces) {
    symbols.push({
      kind: 'interface',
      file: file.file,
      name: iface.name,
      line: iface.location.start.line,
      column: iface.location.start.column,
      extends: iface.extends ?? [],
      memberCount: (iface.members ?? []).length,
      hasMethodMembers: (iface.members ?? []).some((m) => m.type === 'method'),
      memberDocs: Object.fromEntries((iface.members ?? []).filter((m) => m.jsDoc).map((m) => [m.name, m.jsDoc as string])),
    });
  }

  const functions = adapter.extractFunctions(ast);
  for (const func of functions) {
    // A method rides on its class symbol when that class is declared in this
    // file. A method whose type is declared elsewhere (Go declares a struct in
    // one file and its methods in another) is kept as a function symbol that
    // carries its className, so no method is ever dropped.
    if (func.isMethod && func.className !== undefined && classesHere.has(baseTypeName(func.className))) continue;
    symbols.push(extractFunction(file, func, ast, source, packageOf));
  }

  return symbols;
}

function extractClass(
  file: ReaderFile,
  cls: ClassInfo,
  packageOf: PackageResolver,
  interfaceNames: ReadonlySet<string>,
): FileClassSymbol {
  const { ast, adapter, source } = file;
  const syntax = syntaxOf(file);
  const delegated = delegationTestFor(cls.properties ?? [], interfaceNames);
  // Kind-aware: a class at line 1 col 1 shares its start with the file root,
  // which the plain location index returns — and the root's facts are the
  // whole file's (every `instanceof` in it).
  const classNode = findNodeOfKindByLocation(ast.root, cls.location.start, (n) => adapter.isClass(n));

  const methods = cls.methods.map((m) => {
    const methodNode = findNodeByLocation(ast.root, m.location.start);
    return {
      name: m.name,
      line: m.location.start.line,
      column: m.location.start.column,
      ...parameterReadings(m.parameters, adapter),
      lineCount: m.location.end.line - m.location.start.line + 1,
      complexity: methodNode ? adapter.getComplexity(methodNode) : 0,
      throws: methodNode ? syntax.raises(methodNode, adapter, source) : false,
      concernGroups: methodNode
        ? votingConcerns(detectFunctionConcerns(methodNode, adapter, (n) => adapter.getNodeText(n, source), packageOf, delegated)).map((c) => CONCERN_LABELS[c])
        : [],
      largestBlocks: methodNode ? largestBlocks(methodNode) : [],
      jsDoc: m.jsDoc ?? null,
      isNonPublic: m.visibility !== undefined
        ? m.visibility !== 'public'
        : methodNode ? syntax.isNonPublicMethod(methodNode, adapter, source) : false,
      returnType: m.returnType,
    };
  });

  const aggregateComplexity = methods.reduce((sum, m) => sum + m.complexity, 0);

  return {
    kind: 'class',
    file: file.file,
    name: cls.name,
    line: cls.location.start.line,
    column: cls.location.start.column,
    isExported: cls.isExported,
    extends: cls.extends,
    implements: cls.implements ?? [],
    methodCount: cls.methods.length,
    aggregateComplexity,
    instanceofTargets: classNode ? syntax.instanceofTargets(classNode, adapter, source, boundInFile(file)) : [],
    methods,
    ...methodScopeOf(adapter, file.file),
    jsDoc: cls.jsDoc ?? null,
    ...(cls.jsDoc ? {} : lineCommentAbove(source, cls.location.start.line)),
  };
}

/** The class's method-attachment scope, when its language attaches methods apart. */
function methodScopeOf(adapter: LanguageAdapter, file: string): { methodScope?: string } {
  const scope = adapter.methodScopeOf?.(file);
  return scope !== undefined ? { methodScope: scope } : {};
}

function extractFunction(
  file: ReaderFile,
  func: FunctionInfo,
  ast: ReaderFile['ast'],
  source: string,
  packageOf: PackageResolver,
): FileFunctionSymbol {
  const funcNode = findFunctionNode(ast.root, func.location.start, file.adapter);
  const complexity = funcNode ? file.adapter.getComplexity(funcNode) : 0;
  const concernGroups = funcNode
    ? votingConcerns(detectFunctionConcerns(funcNode, file.adapter, (n) => file.adapter.getNodeText(n, source), packageOf)).map((c) => CONCERN_LABELS[c])
    : [];

  return {
    kind: 'function',
    file: file.file,
    name: func.name,
    className: func.className,
    // Only a method whose type is declared elsewhere reaches here with a
    // className; its owner's visibility is the language's rule for the name.
    ...(func.className !== undefined ? { owner: ownerOf(func.className, file.adapter, file.file) } : {}),
    line: func.location.start.line,
    column: func.location.start.column,
    endLine: func.location.end.line,
    isExported: func.isExported,
    isAsync: func.isAsync,
    ...parameterReadings(func.parameters, file.adapter),
    lineCount: func.location.end.line - func.location.start.line + 1,
    complexity,
    concernGroups,
    largestBlocks: funcNode ? largestBlocks(funcNode) : [],
    jsDoc: func.jsDoc ?? null,
    ...(func.jsDoc ? {} : lineCommentAbove(source, func.location.start.line)),
    returnType: func.returnType,
    isAnonymousOrCallback: funcNode ? syntaxOf(file).isInlineCallable(funcNode, file.adapter) : false,
  };
}

/** A separately declared method's owning type: its bare name and whether the
 *  language exports it (by the adapter's rule; true when it has none). */
function ownerOf(className: string, adapter: LanguageAdapter, file: string): { name: string; exported: boolean; scope?: string } {
  const name = baseTypeName(className);
  const scope = adapter.methodScopeOf?.(file);
  return { name, exported: adapter.isExportedName?.(name) ?? true, ...(scope !== undefined ? { scope } : {}) };
}

/** What the file-symbols reader asks of a language's syntax. */
export interface FileSymbolSyntax {
  /** Whether a function's subtree raises (`throw`, Go `panic(…)`): the LSP `throws` signal. */
  raises(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): boolean;
  /** Whether a method node is non-public by its own syntax (a modifier or a private name). */
  isNonPublicMethod(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): boolean;
  /** Whether a function node is an inline callable (a callback argument, a JSX value, an IIFE). */
  isInlineCallable(node: ASTNode, adapter: LanguageAdapter): boolean;
  /** The class body's `instanceof` target names that the file binds, excluding caught-value narrowing. */
  instanceofTargets(classNode: ASTNode, adapter: LanguageAdapter, sourceCode: string, isBound: (name: string) => boolean): string[];
}

/** Each language's syntax; a language with none of its own is read as TypeScript. */
const SYNTAX: Readonly<Record<string, FileSymbolSyntax>> = { go: GO_FILE_SYMBOL_SYNTAX };

/** The file's syntax answers. */
const syntaxOf = (file: ReaderFile): FileSymbolSyntax => SYNTAX[file.format] ?? TS_FILE_SYMBOL_SYNTAX;

/** Find the function/method node at `location`, disambiguating the program root. */
function findFunctionNode(root: ASTNode, location: { line: number; column: number }, adapter: LanguageAdapter): ASTNode | null {
  let found: ASTNode | null = null;
  walkAST(root, (node) => {
    if (found) return;
    if (
      node.location.start.line === location.line &&
      node.location.start.column === location.column &&
      adapter.isFunctionBoundary(node)
    ) {
      found = node;
    }
  });
  return found;
}
