/**
 * Core types for multi-language support
 */

import type { FunctionBlock } from '../facts/symbols.js';
import type { LoopWalks } from '../facts/dataAccess.js';
import type { Binding } from '../facts/provenance.js';
/**
 * Represents a parsed Abstract Syntax Tree
 */
export interface AST {
  root: ASTNode;
  language: string;
  filePath: string;
  errors: ParseError[];
  /** Called by the pipeline after all visitors process a file to reclaim WASM
   *  tree memory. Required, so an adapter cannot forget it and leak every
   *  tree it parses; an AST that owns no tree passes a no-op. */
  dispose: () => void;
}

/**
 * Generic AST node that can represent nodes from any language
 */
export interface ASTNode {
  type: string;
  range: [number, number]; // Start and end byte positions
  location: SourceLocation;
  children?: ASTNode[];
  parent?: ASTNode;
}

/**
 * Location information for source mapping
 */
export interface SourceLocation {
  start: { line: number; column: number };
  end: { line: number; column: number };
}

/**
 * Parse error information
 */
export interface ParseError {
  message: string;
  location: SourceLocation;
  severity: 'error' | 'warning';
}

/**
 * Pattern for matching AST nodes
 */
export interface NodePattern {
  type?: string | string[];
  name?: string | RegExp;
  hasChild?: NodePattern;
  hasParent?: NodePattern;
  custom?: (node: ASTNode) => boolean;
}

/**
 * Function information extracted from AST
 */
export interface FunctionInfo {
  name: string;
  location: SourceLocation;
  parameters: ParameterInfo[];
  returnType?: string;
  isAsync: boolean;
  isExported: boolean;
  isMethod: boolean;
  className?: string;
  jsDoc?: string;
  /** A method's visibility when the language decides it syntactically (Go:
   *  capitalised = public). Absent when the adapter leaves it to the AST walk
   *  (TypeScript's accessibility modifiers). */
  visibility?: 'public' | 'private' | 'protected';
}

// A parameter is plain fact data (function-index facts carry it), so its type lives in facts.
import type { ParameterInfo } from '../facts/functionIndex.js';
export type { ParameterInfo };

/**
 * Class information extracted from AST
 */
export interface ClassInfo {
  name: string;
  location: SourceLocation;
  methods: FunctionInfo[];
  properties: PropertyInfo[];
  extends?: string;
  implements?: string[];
  isAbstract: boolean;
  isExported: boolean;
  jsDoc?: string;
}

/**
 * Property information
 */
export interface PropertyInfo {
  name: string;
  type?: string;
  visibility?: 'public' | 'private' | 'protected';
  isStatic: boolean;
  isReadonly: boolean;
}

/** A name a file declares, with how it is bound (`declaredBindings`). */
export interface DeclaredBinding {
  name: string;
  binding: Binding;
}

/** One UI component's details, as {@link LanguageAdapter.componentDetails} reads them. */
export interface ComponentDetail {
  name: string;
  line: number;
  props?: readonly unknown[];
  hooks?: readonly unknown[];
  jsxElements?: readonly string[];
}

/**
 * Import information extracted from AST
 */
export interface ImportInfo {
  source: string;
  specifiers: ImportSpecifier[];
  location: SourceLocation;
  /**
   * True for a TypeScript `import type …` statement (the `type` keyword sits on
   * the import itself). A type-only import is a separate declaration kind — it
   * erases at compile time and emits no runtime binding — so it is never a
   * duplicate of a value import of the same module. Go has no type-only imports
   * and leaves this absent.
   */
  isTypeOnly?: boolean;
  /**
   * True for a TypeScript `import x = require('m')`: it binds the module's whole
   * CommonJS export (its `export =`, read as the default), a separate declaration
   * kind from an ES `import … from 'm'`, so the two never read as duplicates.
   */
  isImportEquals?: boolean;
}

/**
 * Import specifier details
 */
export interface ImportSpecifier {
  name: string;
  alias?: string;
  isDefault: boolean;
  isNamespace: boolean;
}

/**
 * Export information extracted from AST
 */
export interface ExportInfo {
  name: string;
  location: SourceLocation;
  isDefault: boolean;
  source?: string; // For re-exports
  /** The local binding an aliased clause exports (`export { x as y }` → `x`). */
  local?: string;
}

/**
 * A value a module exports under its own name that is not a function: an
 * exported `const`/`let`/`var` whose initializer is not a function, or a local
 * one listed in an `export { … }` clause. Functions are excluded because the
 * function rules judge them.
 */
export interface ExportedValueInfo {
  name: string;
  location: SourceLocation;
  /** The declaration's doc comment text, or null when it has none. */
  doc: string | null;
  /** Set when it has no doc comment of its own but sits in an unbroken run
   *  (no blank line or other statement) under a comment on an earlier value of
   *  the run, which doc tools attach to that value only: that value's name. */
  sharedDocOn?: string;
}

/** A for-each loop's parts: what it binds per pass, what it iterates, and its body. */
export interface ForEachParts {
  /** The element nodes bound per pass (identifiers or destructuring patterns; Go's `_, row` gives two). */
  readonly elements: ASTNode[];
  readonly iterable: ASTNode;
  readonly body: ASTNode;
}

/** What a declarator or assignment stores, and where (`a, b := x, y`; `obj.f = v`). */
export interface AssignmentParts {
  readonly targets: ASTNode[];
  readonly values: ASTNode[];
}

/** One entry of a record literal: its key node and its value node (null for a method, which has none). */
export interface RecordEntry {
  readonly key: ASTNode;
  readonly value: ASTNode | null;
}

/** A record literal (TypeScript object, Go composite literal, Lua table) read as its parts. */
export interface RecordParts {
  /** The node holding the entries (Go's `literal_value`; the object itself in TypeScript). */
  readonly body: ASTNode;
  /** Whether the literal states its own type (Go `Config{…}`, `map[K]V{…}`) rather than taking its target's. */
  readonly typed: boolean;
  /** The declared type the literal names (`Config`), or null (none, or a `map`/anonymous-struct type spelled out). */
  readonly namedType: ASTNode | null;
  readonly entries: RecordEntry[];
}

/** A binary operation's operator and operands (`a + b` → `+`, `a`, `b`). */
export interface BinaryParts {
  readonly operator: string;
  readonly left: ASTNode;
  readonly right: ASTNode;
}

/** A conditional expression's test and branches (`c ? a : b`). */
export interface ConditionalParts {
  readonly test: ASTNode;
  readonly consequence: ASTNode;
  readonly alternative: ASTNode;
}

/** One name a declaration binds, with the expression it is initialized from. */
export interface DeclaredValue {
  readonly name: string;
  /** The initializer, or null when the declaration gives this name none (`let x;`). */
  readonly value: ASTNode | null;
}

/**
 * A sub-part of a string construction node.
 *
 * - For template literals: the expressions inside \${...}
 * - For binary + concatenations: the non-string-literal operands
 * - For fmt.Sprintf: the non-literal arguments after the format string
 */
export interface DynamicPart {
  text: string;
  /** True when the part is a simple identifier (which may be resolvable). */
  isIdentifier: boolean;
  /** The AST node for this part, when available.  Set for identifier parts
   *  so callers can resolve them via resolveLocalConstant(). */
  node?: ASTNode;
}

/**
 * Result of resolving a local constant/let/var identifier.
 * Null means unresolvable (complex expression, call result, parameter, etc.).
 */
export interface ResolvedConstant {
  /** The RHS text of the declaration (initializer expression). */
  initText: string;
  /** True if the initText is static/placeholder-safe (no dynamic injection). */
  isStatic: boolean;
  /** The line of the declaration, for reassignment checking. */
  declLine: number;
  /** The value expression itself, when the adapter can name it — the SQL value
   *  reader reads it as a node instead of searching for a declarator. */
  valueNode?: ASTNode;
}

/**
 * Parser role: file detection and AST production.
 */
export interface LanguageParser {
  readonly name: string;
  readonly fileExtensions: string[];

  /**
   * Parse a file into an AST
   */
  parse(filePath: string, content: string): Promise<AST>;

  /**
   * Parse a file synchronously, for callers that cannot await (the adapter
   * bridge). A syntax error is recorded on the AST, never thrown.
   *
   * @param filePath - The file's path; it selects the grammar where the
   *   adapter has more than one (`.tsx` vs `.ts`, `.scss` vs `.css`).
   * @param content - The source text.
   * @returns The AST, or null when the parser yields no tree.
   */
  parseSync(filePath: string, content: string): AST | null;

  /**
   * Check if this adapter supports a file
   */
  supportsFile(filePath: string): boolean;

  /**
   * Map a file to the language id recorded on indexed facts, when it differs
   * from `name` (the TypeScript adapter serves both `.ts` and `.js`, which index
   * as `typescript` and `javascript` respectively). Optional: falls back to
   * `name` when absent.
   */
  getLanguageId?(filePath: string): string;
}

/**
 * AST navigation role: structural traversal of the parsed tree.
 */
export interface AstNavigation {
  findNodes(ast: AST, pattern: NodePattern): ASTNode[];
  getParent(node: ASTNode): ASTNode | null;
  getChildren(node: ASTNode): ASTNode[];
}

/**
 * Node information role: reading type/text/name/location off a node.
 */
export interface NodeIntrospection {
  getNodeType(node: ASTNode): string;
  getNodeText(node: ASTNode, sourceCode: string): string;
  getNodeName(node: ASTNode): string | null;
}

/**
 * Language-specific extraction role: pull structured entities out of an AST.
 */
export interface LanguageExtraction {
  extractFunctions(ast: AST): FunctionInfo[];
  extractClasses(ast: AST): ClassInfo[];
  /** A function or method node's parameters (name, declared type, optional, default); empty for anything else. */
  functionParameters(fn: ASTNode): ParameterInfo[];
  /** A function or method node's declared return type as written (`Promise<User>`, Go's `(int, error)`);
   *  undefined when it declares none. Absent for a language without return types (Lua, JSON, CSS). */
  functionReturnType?(fn: ASTNode): string | undefined;
  /** Does a function or method node hand its caller a value though it declares no return type
   *  (`return x`, an arrow's expression body)? Absent for a language whose returns are always declared. */
  functionReturnsValue?(fn: ASTNode): boolean;
  /** A function or method node's largest top-level blocks (where it could be split); empty for anything else. */
  functionBlocks(fn: ASTNode): FunctionBlock[];
  extractImports(ast: AST): ImportInfo[];
  /**
   * Every name the file declares (not its imports), each with its binding and
   * the start offset of its enclosing function as `scope` (0 at file level), in
   * declaration order with no name collapse.
   */
  declaredBindings(ast: AST, sourceCode: string): readonly DeclaredBinding[];
  extractExports(ast: AST): ExportInfo[];
}

/** A call's callee node, what it is called on (`a.b` in `a.b.c(x)`, null for `f(x)`), and the called name. */
export interface CallTarget {
  callee: ASTNode | null;
  receiver: ASTNode | null;
  name: string | null;
}

/** A member access: its object node and property name (`a.b` → `a`, `b`). */
export interface MemberAccess {
  object: ASTNode;
  property: string;
}

/**
 * The expression a wrapper holds: grouping, await and type assertion. A reader
 * that follows a value to its source sees through these, never naming them.
 */
export interface ExpressionWrappers {
  /** The expression inside parentheses (`(x)` → `x`); null for anything else. */
  groupedExpression(node: ASTNode): ASTNode | null;
  /** The operand of an await (`await x` → `x`); null for anything else, and always in languages without await. */
  awaitedExpression(node: ASTNode): ASTNode | null;
  /** The expression a type-only assertion holds (TypeScript `x!`, `x as T`, `x satisfies T` → `x`); null for anything else, and always in languages without them. */
  assertedExpression(node: ASTNode): ASTNode | null;
}

/**
 * A kind of node a reader can ask a tree for, named by what it is rather than
 * by a grammar's node types: `call` is every node `callTarget` reads.
 */
export type NodeKind = 'call';

/**
 * The syntax shapes every reader asks about instead of naming grammar nodes:
 * calls, member and index access, literals, constructions, declarations and
 * assignments, wrappers, for-each loops and function boundaries. The
 * tree-sitter adapters answer all of them from one per-grammar table
 * (syntaxShape.ts `withShapes`).
 */
export interface SyntaxShapes extends ExpressionWrappers {
  /**
   * Every node of `kind` under `root` (itself included), in walk order. The
   * same nodes as walking the subtree and testing each (for `call`, the nodes
   * whose `callTarget` is not null), answered from the tree's listing.
   */
  nodesOfKind(root: ASTNode, kind: NodeKind): ASTNode[];
  /**
   * A call's callee split into what it is called on and the called name.
   * Required, so no reader picks a callee apart by grammar node name.
   * `a.b.c(x)` gives receiver `a.b` and name `c`; `f(x)` gives receiver null
   * and name `f`; null for anything that is not a call.
   */
  callTarget(call: ASTNode): CallTarget | null;
  /** A member access split into object and property; null for anything else. */
  memberAccess(node: ASTNode): MemberAccess | null;
  /**
   * The plain names one declaration node binds, each with its initializer
   * (TypeScript `const x = e`, Go `x := e` / `var x = e`, paired by position).
   * Empty for anything that is not a declaration.
   */
  declaredValues(node: ASTNode): DeclaredValue[];
  /** The object an index access reads from (`a[i]` → `a`); null for anything else. */
  indexedObject(node: ASTNode): ASTNode | null;
  /** A for-each loop's element(s), iterable and body (`for (const x of xs)`, Go `for _, x := range xs`); null for anything else. */
  forEachParts(loop: ASTNode): ForEachParts | null;
  /** Whether a node opens a function body of its own (declaration, method, closure or lambda), so a walk of the enclosing function stops there. */
  isFunctionBoundary(node: ASTNode): boolean;
  /** The values a declaration, declarator or assignment stores (`const q = "…"` → the literal); null when the node is not one. */
  assignedValues(node: ASTNode): ASTNode[] | null;
  /** A single declarator or assignment's targets and values (declaration groups are not one); null for anything else. */
  assignmentParts(node: ASTNode): AssignmentParts | null;
  /** A record literal's parts, seeing through an address-of (`&Config{…}`); null for anything else. */
  recordParts(node: ASTNode): RecordParts | null;
  /** Whether a node is a plain literal value (string, number, boolean, null); false in languages that do not describe them. */
  isPlainLiteral(node: ASTNode): boolean;
  /** The operand of a spread (`...xs` → `xs`); null for anything else. */
  spreadOperand(node: ASTNode): ASTNode | null;
  /** The expressions a template literal interpolates (`\`a ${x}\`` → `x`), in order; null for anything that is not a template. */
  interpolatedValues(node: ASTNode): ASTNode[] | null;
  /** A string or template literal's pieces in order: literal text, or null for each interpolated value; null for anything else. */
  literalPieces(node: ASTNode): (string | null)[] | null;
  /** Whether a node is a control-flow block (if, loop, switch, select, try) whose body is code of its own. */
  isControlBlock(node: ASTNode): boolean;
  /** Whether a node ends an expression when climbing out of it: a statement, declarator or block. */
  isStatementBoundary(node: ASTNode): boolean;
  /** Whether a node is a comment. */
  isComment(node: ASTNode): boolean;
  /** Whether a node declares a type rather than holding code (Go `type X struct{…}`). */
  isTypeDeclaration(node: ASTNode): boolean;
  /** A binary operation's operator and operands; null for anything else. */
  binaryParts(node: ASTNode): BinaryParts | null;
  /** A conditional expression's test and branches (`c ? a : b`); null for anything else, and always in languages without one. */
  conditionalParts(node: ASTNode): ConditionalParts | null;
  /** A string literal's runtime value; null when it interpolates, or for anything else. */
  literalStringValue(node: ASTNode): string | null;
  /** Whether the node is a template literal (a string kind that may interpolate, such as a TypeScript backtick string); false in languages without one. */
  isTemplateLiteral(node: ASTNode): boolean;
  /** The type a construction builds (`Database` in `new Database(p)`); null for anything else, and in languages without constructor syntax. */
  constructedType(node: ASTNode): ASTNode | null;
  /** The keys an object literal names (`{ model, env: e }` → `model`, `env`); null for anything that is not one. */
  objectKeys(node: ASTNode): string[] | null;
}

/**
 * Node predicate role: classify AST nodes by kind.
 */
export interface NodePredicates {
  isClass(node: ASTNode): boolean;
  isFunction(node: ASTNode): boolean;
  isMethod(node: ASTNode): boolean;
  isLoop(node: ASTNode): boolean;
  /**
   * What drives a loop's (or iterator call's) repetition, and whether its body
   * always leaves it. Required, so every language answers the N+1 question the
   * same way.
   */
  describeLoop(loop: ASTNode): LoopShape;
  /**
   * The loops that run a node again for each item, innermost first: the loops
   * around it, less those that run it at most once or per batch. Absent for a
   * language that does not tell them apart.
   */
  repeatingLoops?(node: ASTNode): ASTNode[];
  /**
   * Each UI component the file declares, with the props, hooks and child
   * elements it uses, keyed by name and start line as the function index keys
   * it. Absent in a language without UI components.
   */
  componentDetails?(ast: AST, sourceCode: string, filePath: string): ComponentDetail[];
  /**
   * A call's arguments in order, without punctuation or comments. Required,
   * so no reader rebuilds the list and keeps a comment as an argument. Empty
   * for anything that is not a call, and for a call with no argument list
   * (a tagged template).
   */
  callArguments(call: ASTNode): readonly ASTNode[];
  /**
   * The names a file binds to a whole imported package or namespace (Go: an
   * import's alias, else its package name; TypeScript: `import * as x`). Such a
   * name reaches the package's declarations (`model.KindAdmin`); it never holds
   * a value. Empty in languages without package imports.
   */
  namespaceBindings(root: ASTNode): ReadonlySet<string>;
  /** Whether the node is a plain name reference (`db`, `x`): not a property, field, type or keyword name. */
  isIdentifier(node: ASTNode): boolean;
  /**
   * Whether the node is the language's keyword for the enclosing object
   * (TypeScript `this`/`super`). False in languages whose receiver is an
   * ordinary named parameter (Go, Lua's `self`).
   */
  isSelfReference(node: ASTNode): boolean;
  /** A string literal in this grammar (TypeScript `string`/`template_string`,
   *  Go `interpreted_string_literal`/`raw_string_literal`, Lua `string`).
   *  Required, so every fact built on string literals reads every language. */
  isStringLiteral(node: ASTNode): boolean;
  /**
   * Does this language's reference duplicate-literal linter count a string
   * literal at this position? The positions are the external tool's, not ours:
   * Go follows goconst as golangci-lint runs it (the whole right side of an
   * assignment, an `==`/`!=` operand, a `case` item, a `return` result, a
   * composite-literal element; never a call argument or an operand of `+`).
   * TypeScript follows sonarjs no-duplicate-string, which counts every
   * position the duplicate-string rule does not already exclude.
   */
  isCountedLiteralPosition(literal: ASTNode): boolean;
  /** True for a string literal that is declaration metadata, not a code value: a JSX attribute value, a Go struct tag. */
  isMetadataLiteral(literal: ASTNode): boolean;
  /** The plain names `scope` binds to values of its own (parameters and
   *  locals, closures included): a bare call through one calls whatever the
   *  name holds, not a declared function of that name. */
  localBindingNames(scope: ASTNode): Set<string>;
  /** True for the leaf holding a string literal's text, without its quotes
   *  (TypeScript's `string_fragment`); false where the grammar has none. */
  isStringContent(node: ASTNode): boolean;
  /** True for a value that can never be text: a number, boolean, null, regex, collection, function, class or spread. */
  isNonTextValue(node: ASTNode): boolean;
  /** The value a `return` statement returns; null for a bare `return` or anything that is not one. */
  returnedValue(node: ASTNode): ASTNode | null;
}

/**
 * Advanced analysis role: type info, documentation, and complexity.
 */
export interface AdvancedAnalysis {
  getDocumentation(node: ASTNode): string | null;
  /** Whether the language makes a top-level identifier with this name visible
   *  outside its package by its spelling alone (Go: an upper-case first
   *  letter). Absent for languages that export with a keyword. */
  isExportedName?(name: string): boolean;
  /** Where a method declared apart from its type attaches (Go: the file's
   *  package directory). Absent for languages that declare methods inside
   *  the type. */
  methodScopeOf?(file: string): string;
  getComplexity(node: ASTNode): number;
}

/**
 * Optional capabilities a language may or may not provide.
 *
 * String-construction capabilities replace text-pattern heuristics for SQL
 * injection detection with AST-level knowledge of how each host language
 * constructs dynamic strings. When a language adapter does not implement
 * these, the caller falls back to the legacy text-pattern approach (Legacy
 * check disabled in v3.4.7 — if no adapter capability is present, no
 * injection risk is flagged).
 */
export interface OptionalCapabilities {
  /** Every syntax table and reader the shared readers ask of this language
   *  (see vocabulary.ts); absent for a language no shared reader reads. */
  readonly vocabulary?: import('./vocabulary.js').LanguageVocabulary;
  /** The fact formats this adapter's files are recorded as, so a format-keyed fact finds its language. */
  readonly formats?: readonly import('../facts/format.js').Format[];
  /** The package ecosystem the language's projects declare dependencies in;
   *  absent for a language without one. */
  readonly ecosystem?: import('./languageSupportTypes.js').PackageEcosystem;
  /**
   * The project's entry points no import names: files a manifest declares as
   * entries (package.json, scripts) or loads (WoW `.toc`/`.xml` for Lua).
   * Absent for a language without such manifests.
   * @param projectRoot - The project root.
   * @param corpusFiles - Every file of the tree (absolute paths).
   * @returns The entry files, and the manifest files read only to find them (absolute).
   */
  entryPoints?(projectRoot: string, corpusFiles: readonly string[]): { loaded: string[]; manifests: string[] };
  /** The language's module system, when its imports are module specifiers
   *  resolved against project files; absent otherwise. */
  readonly moduleSystem?: import('./languageSupportTypes.js').ModuleSystem;
  /**
   * A config module's export as a static value, read without executing it.
   * Absent for a language whose config files are not modules.
   * @param filePath - The config file.
   * @param sourceText - Its text.
   * @returns The literal value, or why it could not be reduced to one.
   */
  staticModuleExport?(filePath: string, sourceText: string): import('./languageSupportTypes.js').StaticExtractResult;

  /** Extract interfaces (for languages that support them). */
  extractInterfaces?(ast: AST): InterfaceInfo[];

  /**
   * Returns true if the node is a dynamically-constructed string —
   * template literal with interpolation, binary + concatenation,
   * fmt.Sprintf call, etc. A plain string literal or raw string without
   * interpolation returns false.
   */
  isDynamicStringConstruction?(node: ASTNode): boolean;

  /**
   * Returns the dynamic sub-parts of a string construction node.
   * For template literals: the template_substitution children.
   * For binary + concatenations: the non-string-literal operands.
   * For fmt.Sprintf: the non-literal arguments after the format string.
   * Returns an empty array for static strings (plain literals).
   */
  getDynamicParts?(node: ASTNode, sourceCode: string): DynamicPart[];

  /**
   * Resolve a local constant/let/var declaration for an identifier node.
   * Searches the enclosing function scope for a declaration matching the
   * identifier's text. Returns null when the identifier cannot be
   * statically resolved (complex expression, parameter, reassigned, etc.).
   *
   * @param identifierNode - An identifier node to resolve
   * @param ast - The full AST for scope traversal
   * @param sourceCode - The source text
   */
  resolveLocalConstant?(identifierNode: ASTNode, ast: AST, sourceCode: string): ResolvedConstant | null;

  /**
   * Every whole value a name is set to (its declaration's value and each plain
   * reassignment) when nothing else ever sets it, so each is a complete text
   * the name may hold: `q := "SELECT …"; if f { q = "SELECT …" }`. Null when
   * any write is partial (`+=`, an element store), a value cannot be seen, or
   * the language does not say. Read by the SQL value reader, which reads a
   * name set on several paths as each of its values.
   *
   * @param identifierNode - An identifier use.
   */
  wholeValues?(identifierNode: ASTNode): ASTNode[] | null;

  /**
   * The name an identifier use reaches when its file declares that name
   * nowhere, so it names a package-level declaration in another file of the
   * same package (Go: one namespace across a package's files). Null when the
   * file declares the name, or the language has no such scope. The SQL value
   * reader keeps such a name as a hole in a statement template, filled from
   * the package's {@link packageConstants}.
   *
   * @param identifierNode - An identifier use.
   */
  packageScopeName?(identifierNode: ASTNode): string | null;

  /**
   * Every package-level constant this file declares whose value is one
   * literal string, by name with that string's value: what another file of the
   * package reads through {@link packageScopeName}.
   *
   * @param ast - The file's tree.
   */
  packageConstants?(ast: AST): Readonly<Record<string, string>>;

  /**
   * Returns true if an interpolated expression is provably safe to embed in a
   * SQL string — a compile-time constant, quote-escaped sanitizer, ternary of
   * safe branches, static-array `.map().join()`, local function call with a
   * safe body and safe call sites, or a guard-validated parameter.  Used to
   * clear cross-function false positives without weakening raw-input detection.
   *
   * @param node - The expression node inside a ${…} substitution (or operand).
   * @param ast - The full AST for scope traversal.
   * @param sourceCode - The source text.
   */
  isSafeInterpolation?(node: ASTNode, ast: AST, sourceCode: string): boolean;

  /**
   * The names declared in another file of the same package that a dynamic SQL
   * part is safe given: if every one is a constant there, the part is
   * value-free. Null when the part does not hinge on such names (it is safe
   * already, or unsafe regardless). A per-file pass cannot see sibling files, so
   * the corpus side checks the names against the package's declarations.
   *
   * @param node - The expression node inside a dynamic SQL string.
   * @param ast - The full AST for scope traversal.
   * @param sourceCode - The source text.
   */
  siblingConstantDependencies?(node: ASTNode, ast: AST, sourceCode: string): readonly string[] | null;

  /**
   * The values the module exports under their own names that are not
   * functions, each with its declaration's doc comment. Absent for a language
   * whose exported values another fact describes (Go: `declaration-docs`).
   *
   * @param ast - The parsed file.
   * @returns One entry per exported value name.
   */
  extractExportedValues?(ast: AST): ExportedValueInfo[];

  /**
   * True for a parameter the language passes as ambient scope rather than as
   * an input the caller chooses: Go's `context.Context` (by convention the
   * first parameter of nearly every call chain), TypeScript's `this`
   * pseudo-parameter (a type annotation, not an argument). Such a parameter is
   * not counted toward a function's parameter count and needs no `@param`.
   *
   * @param parameter - The extracted parameter.
   */
  isAmbientParameter?(parameter: ParameterInfo): boolean;

  /**
   * A string-formatting call with a literal format (Go's `fmt.Sprintf("SELECT
   * %s FROM t WHERE id = %d", cols, id)`): the format's literal text split at
   * each verb (`%%` unescaped), and the value filling each verb — `scalar`
   * when its verb prints only a number or boolean. Null when the node is no
   * such call, or its verbs and values do not pair one to one (`%[2]s`, `%*d`).
   * The SQL value reader joins the pieces with each value's own reading; a
   * scalar it cannot read is a bound-value placeholder, anything else it cannot
   * read leaves the whole text unreadable.
   *
   * @param node - A call node.
   * @param sourceCode - The source text.
   * @returns The format pieces (one more than the values) and the values, or null.
   */
  formatCall?(node: ASTNode, sourceCode: string): { pieces: readonly string[]; values: readonly { node: ASTNode; scalar: boolean }[] } | null;

  /**
   * A printf-style call's format argument, whatever its shape (a literal, or a
   * literal joined to a value: `fmt.Sprintf(\`… WHERE \`+where, 1)`), and the
   * pattern of its verbs, so a partial SQL reading can put a placeholder where
   * each verb prints. Null when the node is no such call.
   *
   * @param node - A call node.
   * @param sourceCode - The source text.
   * @returns The format argument and the verb pattern (global; a match equal to
   *   `escapedPercent` prints a literal `%`), or null.
   */
  formatTemplate?(node: ASTNode, sourceCode: string): { format: ASTNode; verbs: RegExp; escapedPercent: string } | null;

  /**
   * Is this identifier, where it is used, a handle the enclosing function was
   * handed by its caller: one of its parameters, or a name destructured from
   * one (\`const { tx } = args\`)? A method's receiver is not handed: it is the
   * object itself. Whether a handed handle is a transaction is judged from the
   * returned type text and the name (see chainRootInTransaction).
   *
   * @param identifier - An identifier node (a call chain's receiver root).
   * @param sourceCode - The source text.
   * @returns The binding's declared type text (null when it has none, or the
   *   name is destructured), or null when the name is not handed.
   */
  handedHandle?(identifier: ASTNode, sourceCode: string): { typeText: string | null } | null;

  /**
   * The database round trips a file issues: one per call that sends a SQL
   * statement, read from the syntax tree (a statement's subqueries, UNION
   * branches or CTEs are one round trip). Absent for a language whose query
   * sites are located by the text scan.
   *
   * @param ast - The parsed file.
   * @param sourceCode - The source text.
   * @returns Each site's 1-based position and the called method's name.
   */
  querySites?(ast: AST, sourceCode: string): readonly { line: number; column: number; method: string }[];
  /**
   * Does the code throw away what this call returns? True when the call (or
   * the chain run on its result, `db.prepare(sql).run()`) stands as a
   * statement of its own, or its result is assigned to the blank identifier.
   * An `INSERT … ON CONFLICT DO NOTHING` whose affected-row count is thrown
   * away writes only; one whose count is read asks whether the row was there.
   * Absent for a language that does not tell.
   *
   * @param call - A `call_expression` node.
   * @returns True when nothing reads the call's result.
   */
  callResultDiscarded?(call: ASTNode): boolean;

  /**
   * Returns true when an interpolated expression is manually quote-escaped —
   * `x.replace(/'/g, "''")`, `x.replace(/"/g, '""')`, `x.replaceAll("'", "''")`,
   * or `x.split("'").join("''")` (and the double-quote variants).  Such input is
   * NOT provably safe (single-quote doubling handles only the single-quote
   * vector), but it is *defended* — the caller should downgrade an injection
   * finding from `critical` to `high` ("verify escaping") rather than assert
   * a live vulnerability.  Complements `isSafeInterpolation`, which clears only
   * provably-safe expressions.
   *
   * @param node - The expression node inside a ${…} substitution (or operand).
   * @param ast - The full AST for scope traversal.
   * @param sourceCode - The source text.
   */
  isEscapedInterpolation?(node: ASTNode, sourceCode: string): boolean;
}

/** What drives a loop's repetition (see `describeLoop`). */
export interface LoopShape {
  /**
   * What it repeats over:
   * - `literal`: a collection written in the code (`for _, s := range
   *   []string{"a", "b"}`, `['a', 'b'].forEach(…)`), a count fixed by the source;
   * - `data`: a collection or a count read from data (`for (const u of users)`,
   *   `for (let i = 0; i < n; i++)`);
   * - `none`: nothing, only a condition or no bound at all (`while (more)`,
   *   `for {}`, `for attempt := 0; ; attempt++`); it ends from its body;
   * - `batch`: a count read from data, stepped by more than one item a pass
   *   (`for (let i = 0; i < n; i += size)`): it repeats per batch, not per item.
   */
  walks: LoopWalks;
  /** The body's last statement leaves the loop (`return`, `break`, `throw`):
   *  it repeats only through `continue`, as a retry does. */
  endsInExit: boolean;
  /** The names the loop assigns, increments or takes the address of, in its
   *  header or body (`offset += n`, `cursor = page.at(-1).id`, `&lastID`): the
   *  values it advances from one pass to the next. New declarations are not
   *  writes. */
  writes: ReadonlySet<string>;
  /** The names the loop declares for itself, in its header or body: loop
   *  variables (`for _, item := range xs`, `for (const row of rows)`), an
   *  iterator callback's parameters, and locals declared inside. Each can hold
   *  a different value every pass. Report too many rather than too few: a call
   *  whose arguments name none of these, nor anything in `writes`, is read as
   *  asking the same thing every pass. */
  binds: ReadonlySet<string>;
  /** Its body leaves it as soon as something it fetched comes back empty, at
   *  the top level (`if len(page) == 0 { return }`, `if (!rows.length) break`):
   *  it drains a source a page at a time. */
  drainsPages?: boolean;
  /** Its body waits on every pass, at the top level (`await sleep(ms)`,
   *  `time.Sleep(d)`, `<-ticker.C`): it polls, repeating once per wait rather
   *  than once per item. A wait only on an error path does not count. */
  waitsEachPass?: boolean;
}

/** The shape of anything that is not a loop: data-driven, as a conservative default. */
export const NOT_A_LOOP: LoopShape = { walks: 'data', endsInExit: false, writes: new Set(), binds: new Set() };

/**
 * Language adapter interface - must be implemented for each language.
 *
 * Composed from role interfaces (Spec-33 interface-segregation): a single
 * 35-member interface once forced every adapter to implement all members at
 * once, bloating each adapter class (the TypeScript adapter grew to 78
 * methods, Go to 53). Splitting into roles lets adapters implement the
 * capabilities they support and compose them back into a full adapter.
 */
export interface LanguageAdapter
  extends LanguageParser,
    AstNavigation,
    NodeIntrospection,
    LanguageExtraction,
    NodePredicates,
    SyntaxShapes,
    AdvancedAnalysis,
    OptionalCapabilities {}

/**
 * Interface information extracted from AST
 */
export interface InterfaceInfo {
  name: string;
  location: SourceLocation;
  members: Array<{
    name: string;
    type: 'method' | 'property';
    location: SourceLocation;
    /** The member's own doc comment, when it has one. */
    jsDoc?: string;
  }>;
  extends?: string[];
  isExported: boolean;
}