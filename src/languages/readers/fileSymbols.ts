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
import { getRawNode } from '../tree-sitter/rawNode.js';
import { baseTypeName } from '../typeName.js';
import { findNodeByLocation, findNodeOfKindByLocation } from '../locationIndex.js';
import { detectFunctionConcerns, delegationTestFor, votingConcerns, CONCERN_LABELS, isFunctionNodeType, packageResolverFor, type PackageResolver } from './functionConcerns.js';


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
      throws: methodNode ? nodeThrows(methodNode) : false,
      concernGroups: methodNode
        ? votingConcerns(detectFunctionConcerns(methodNode, (n) => adapter.getNodeText(n, source), packageOf, delegated)).map((c) => CONCERN_LABELS[c])
        : [],
      largestBlocks: methodNode ? largestBlocks(methodNode) : [],
      jsDoc: m.jsDoc ?? null,
      isNonPublic: m.visibility !== undefined
        ? m.visibility !== 'public'
        : methodNode ? isNonPublicMethod(methodNode, adapter, source) : false,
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
    instanceofTargets: classNode ? extractInstanceofTargets(classNode, adapter, source, boundInFile(file)) : [],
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
  const funcNode = findFunctionNode(ast.root, func.location.start);
  const complexity = funcNode ? file.adapter.getComplexity(funcNode) : 0;
  const concernGroups = funcNode
    ? votingConcerns(detectFunctionConcerns(funcNode, (n) => file.adapter.getNodeText(n, source), packageOf)).map((c) => CONCERN_LABELS[c])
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
    isAnonymousOrCallback: funcNode ? isAnonymousOrCallback(funcNode, file.adapter) : false,
  };
}

/** A separately declared method's owning type: its bare name and whether the
 *  language exports it (by the adapter's rule; true when it has none). */
function ownerOf(className: string, adapter: LanguageAdapter, file: string): { name: string; exported: boolean; scope?: string } {
  const name = baseTypeName(className);
  const scope = adapter.methodScopeOf?.(file);
  return { name, exported: adapter.isExportedName?.(name) ?? true, ...(scope !== undefined ? { scope } : {}) };
}

// ── Helpers (re-homed from UniversalSOLIDAnalyzer) ───────────────────────────

/** True when the subtree raises: a `throw` statement (TypeScript) or a call
 *  to the builtin `panic` (Go). Like the shared nested-function set, this names
 *  each grammar's construct in one place rather than branching on language. */
function nodeThrows(node: ASTNode): boolean {
  let raises = false;
  walkAST(node, (n) => {
    if (n.type === 'throw_statement') raises = true;
    else if (n.type === 'call_expression' && n.children?.[0]?.type === 'identifier' && getRawNode(n.children[0]).text === 'panic') raises = true;
  });
  return raises;
}

// ── Documentation skip signals (re-homed from UniversalDocumentationAnalyzer) ─

/**
 * True when a method is non-public: an accessibility modifier of `private` /
 * `protected`, or a `#`-prefixed (JS private) / `_`-prefixed (convention) name.
 * This is the R1.2 signal `method-documentation` and the method arm of the
 * function/param/return skip use. Re-homed verbatim — it reads the AST node's
 * children and name, which the rule cannot reach once the tree is freed.
 */
function isNonPublicMethod(
  node: ASTNode,
  adapter: ReaderFile['adapter'],
  sourceCode: string,
): boolean {
  const type = adapter.getNodeType(node);
  if (type !== 'method_definition' && type !== 'public_field_definition') {
    return false;
  }

  if (node.children) {
    for (const child of node.children) {
      const childType = adapter.getNodeType(child);
      if (
        childType === 'accessibility_modifier' ||
        childType === 'private' ||
        childType === 'protected'
      ) {
        const text = adapter.getNodeText(child, sourceCode).trim();
        if (text === 'private' || text === 'protected') {
          return true;
        }
      }
    }
  }

  const propName = getMethodName(node, adapter, sourceCode);
  if (propName && (propName.startsWith('#') || propName.startsWith('_'))) {
    return true;
  }

  return false;
}

/** The name of a method-definition node (property_identifier or identifier). */
function getMethodName(
  node: ASTNode,
  adapter: ReaderFile['adapter'],
  sourceCode: string,
): string | null {
  if (node.children) {
    for (const child of node.children) {
      const type = adapter.getNodeType(child);
      if (type === 'property_identifier' || type === 'identifier') {
        return adapter.getNodeText(child, sourceCode).trim();
      }
    }
  }
  return null;
}

/**
 * True when the node is an anonymous arrow/function expression used as a call
 * argument, JSX attribute value, object/array literal passed as an argument, or
 * an IIFE (R1.1 — inline callables are skipped, not downgraded). Re-homed
 * verbatim; the rule cannot reach the parent chain once the tree is freed.
 */
function isAnonymousOrCallback(node: ASTNode, adapter: ReaderFile['adapter']): boolean {
  const nodeType = adapter.getNodeType(node);
  const parent = adapter.getParent(node);
  if (!parent) return false;

  const parentType = adapter.getNodeType(parent);

  if (
    nodeType === 'arrow_function' ||
    nodeType === 'function_expression' ||
    nodeType === 'generator_function'
  ) {
    if (isInlineInCallArguments(parent, adapter)) return true;
    if (isJsxAttributeValue(parentType)) return true;
    if (parentType === 'call_expression' && isIifeCallee(node, parent, adapter)) return true;
  }

  return false;
}

/** (a)/(c) — true when `parent` positions the inline callable as a call argument. */
function isInlineInCallArguments(parent: ASTNode, adapter: ReaderFile['adapter']): boolean {
  const parentType = adapter.getNodeType(parent);
  if (parentType === 'arguments') return true;

  if (parentType === 'pair') {
    const gp = adapter.getParent(parent);
    if (gp && (adapter.getNodeType(gp) === 'object' || adapter.getNodeType(gp) === 'object_pattern')) {
      const ggp = adapter.getParent(gp);
      return !!(ggp && adapter.getNodeType(ggp) === 'arguments');
    }
  }

  if (parentType === 'array') {
    const gp = adapter.getParent(parent);
    return !!(gp && adapter.getNodeType(gp) === 'arguments');
  }

  return false;
}

/** (b) — true when the parent type is a JSX attribute/expression value. */
function isJsxAttributeValue(parentType: string): boolean {
  return (
    parentType === 'jsx_expression' ||
    parentType === 'jsx_attribute' ||
    parentType === 'jsx_self_closing_element' ||
    parentType === 'jsx_opening_element'
  );
}

/** (d) — true when `node` is the callee (not an argument) of the call expression. */
function isIifeCallee(node: ASTNode, parent: ASTNode, adapter: ReaderFile['adapter']): boolean {
  const fnChild = getFirstChildOfType(parent, [
    'arrow_function',
    'function_expression',
    'function',
    'identifier',
    'member_expression',
    'call_expression',
  ]);
  if (!fnChild) return false;
  return (
    fnChild.location.start.line === node.location.start.line &&
    fnChild.location.start.column === node.location.start.column
  );
}

/** The first child node matching one of the given types. */
function getFirstChildOfType(node: ASTNode, types: string[]): ASTNode | null {
  if (!node.children) return null;
  for (const child of node.children) {
    if (types.includes(child.type)) {
      return child;
    }
  }
  return null;
}

/** The non-builtin `instanceof` target names in the class body. The rule
 *  resolves these against the corpus-wide class declarations to separate a
 *  genuine OCP `instanceof` (a domain type) from an Error-subclass
 *  catch-dispatch, which is not an extensibility signal.
 *
 *  An `instanceof` whose subject is a catch clause's bound parameter (or a
 *  local aliasing it inside that catch) is skipped outright: narrowing a caught
 *  value by class is the language's only typed-catch idiom, not a type switch
 *  over the class's own domain. This is syntactic, so it holds even when the
 *  target's `extends Error` chain does not resolve (e.g. a diff-scoped run whose
 *  resolution fact lacks the error's declaring file). A domain `instanceof`
 *  inside a catch on a non-caught subject still counts. */
function extractInstanceofTargets(
  classNode: ASTNode,
  adapter: ReaderFile['adapter'],
  sourceCode: string,
  isBound: (name: string) => boolean,
): string[] {
  const targets = new Set<string>();
  walkAST(classNode, (node) => {
    if (node.type !== 'binary_expression') return;
    const text = adapter.getNodeText(node, sourceCode);
    const m = /\binstanceof\s+([A-Za-z_$][\w$]*)/.exec(text);
    if (!m || !isBound(m[1])) return;
    if (isCaughtValueSubject(node, classNode, (n) => adapter.getNodeText(n, sourceCode))) return;
    targets.add(m[1]);
  });
  return [...targets];
}

/** Expression wrappers that do not change which value is tested:
 *  `(e)`, `e as T`, `e!`, `<T>e`, `e satisfies T`. */
const TRANSPARENT_WRAPPERS = new Set([
  'parenthesized_expression', 'as_expression', 'non_null_expression',
  'type_assertion', 'satisfies_expression',
]);

/** Strip transparent wrappers down to the tested expression. */
function unwrapOperand(node: ASTNode | undefined): ASTNode | undefined {
  let cur = node;
  while (cur && TRANSPARENT_WRAPPERS.has(cur.type)) {
    cur = cur.children?.find((c) => c.type !== '(' && c.type !== ')' && c.type !== '!' && c.type !== '<');
  }
  return cur;
}

const FUNCTION_SCOPE_TYPES = new Set([
  'arrow_function', 'function_expression', 'function_declaration', 'function',
  'method_definition', 'generator_function', 'generator_function_declaration',
]);

/** True when a function node declares `name` among its parameters (any
 *  identifier in its parameter list, or the bare arrow parameter). Over-matching
 *  (e.g. a default value naming it) only makes the exemption stop — the
 *  conservative direction. */
function declaresParam(fn: ASTNode, name: string, text: (n: ASTNode) => string): boolean {
  for (const child of fn.children ?? []) {
    if (child.type === 'identifier' && fn.type === 'arrow_function' && text(child) === name) return true;
    if (child.type !== 'formal_parameters') continue;
    let found = false;
    walkAST(child, (n) => { if (!found && n.type === 'identifier' && text(n) === name) found = true; });
    if (found) return true;
  }
  return false;
}

/** The names bound to the caught value in a catch clause: its parameter plus
 *  any `const/let/var x = <param>` (transitively, in source order) inside its
 *  body. Empty for a destructured or parameterless catch. */
function caughtNames(catchClause: ASTNode, text: (n: ASTNode) => string): Set<string> {
  const names = new Set<string>();
  const param = catchClause.children?.find((c) => c.type === 'identifier');
  if (!param) return names;
  names.add(text(param));
  const body = catchClause.children?.find((c) => c.type === 'statement_block');
  if (!body) return names;
  walkAST(body, (n) => {
    if (n.type !== 'variable_declarator') return;
    const [id, ...rest] = n.children ?? [];
    if (id?.type !== 'identifier') return;
    const value = unwrapOperand(rest.find((c) => c.type !== '=' && c.type !== 'type_annotation'));
    if (value?.type === 'identifier' && names.has(text(value))) names.add(text(id));
  });
  return names;
}

/** True when the `instanceof` expression's left operand is the value a lexically
 *  enclosing catch clause bound (its parameter or an alias of it), with no
 *  intervening function that rebinds the name as a parameter. */
function isCaughtValueSubject(binExpr: ASTNode, boundary: ASTNode, text: (n: ASTNode) => string): boolean {
  const subject = unwrapOperand(binExpr.children?.[0]);
  if (subject?.type !== 'identifier') return false;
  const name = text(subject);
  for (let cur = binExpr.parent; cur && cur !== boundary; cur = cur.parent) {
    if (FUNCTION_SCOPE_TYPES.has(cur.type) && declaresParam(cur, name, text)) return false;
    if (cur.type === 'catch_clause') {
      if (caughtNames(cur, text).has(name)) return true;
    }
  }
  return false;
}

/** Find the function/method node at `location`, disambiguating the program root. */
function findFunctionNode(root: ASTNode, location: { line: number; column: number }): ASTNode | null {
  let found: ASTNode | null = null;
  walkAST(root, (node) => {
    if (found) return;
    if (
      node.location.start.line === location.line &&
      node.location.start.column === location.column &&
      isFunctionNodeType(node.type)
    ) {
      found = node;
    }
  });
  return found;
}
