/**
 * Symbol facts: the functions, classes (or types) with their methods, and
 * interfaces a file declares, with the metrics and documentation text the
 * symbol rules read. Plain, serializable data (see specs/layered-facts.md).
 */

/**
 * One symbol extracted from a parsed file by the per-file symbol processor.
 *
 * The shape is the *serializable projection* of the adapter's `FunctionInfo` /
 * `ClassInfo` / `InterfaceInfo`, plus every metric a symbol-level rule needs —
 * computed in the processor, where the AST lives, so that `analyze` is pure
 * threshold comparison over plain data. No tree-sitter node survives here: a
 * node carries methods and cannot satisfy §4's `Serializable` arm.
 *
 * The name is plural (inherited from the spec's `FactShapes` key) but each
 * element is ONE symbol; `FactShapes['file-symbols']` is the corpus-wide array
 * of them, and a per-file processor returns the subset for its one file.
 *
 * §3.2 vertical slice (this landing's first fact kind) migrates the SOLID
 * rules onto the `function`/`class`/`interface` arms; `concernGroups`,
 * `instanceofTargets`, `throws` and `aggregateComplexity` are the pre-computed
 * signals those rules used to walk the AST to obtain. `jsDoc` (the comment
 * *text*, not a boolean) and
 * `returnType` serve the documentation rules; the DRY / security / react rules
 * that currently declare `file-symbols` are re-declared against their own facts
 * in the "repeat for the other twelve" step, not served by this shape.
 */
/** One top-level block of a function body, by what a reader calls it and its lines. */
export interface FunctionBlock {
  /** `an \`if\``, `a loop`, `\`useEffect(…)\``, `the returned JSX`. */
  label: string;
  line: number;
  endLine: number;
}

/**
 * One symbol in the `file-symbols` fact: a function, class or interface with pre-computed
 * metrics. The SOLID and documentation rules read it.
 */
export type FileSymbols = FileFunctionSymbol | FileClassSymbol | FileInterfaceSymbol;

/** A method, as a class symbol carries it (metrics pre-computed at process time). */
export type FileMethodSymbol = {
  name: string;
  line: number;
  column?: number;
  parameterCount: number;
  parameterNames: string[];
  /** Parameters left out of `parameterCount` because the language passes them
   *  as ambient scope (Go's `ctx context.Context`); absent when there are none. */
  ambientParameterNames?: string[];
  lineCount: number;
  complexity: number;
  /** True when the method body contains a `throw` (LSP override signal). */
  throws: boolean;
  /** Voting concern-group labels (empty = single-purpose); SRP reads these. */
  concernGroups: string[];
  /** The body's largest top-level blocks: where function-length says to split. */
  largestBlocks?: FunctionBlock[];
  /** JSDoc comment text, or null when absent (method-documentation reads it). */
  jsDoc: string | null;
  /** True when private/protected/#-named/_-prefixed (R1.2 non-public skip). */
  isNonPublic: boolean;
  /** Return-type annotation (return-documentation reads this). */
  returnType?: string;
  /** Set when it declares no return type but returns a value (return-documentation reads this). */
  returnsValue?: boolean;
};

/** A standalone function (or a method surfaced outside its class for size rules). */
export type FileFunctionSymbol = {
  kind: 'function';
  file: string;
  name: string;
  /** Set when this function is a method; empty/absent for a free function. */
  className?: string;
  /** For a method declared apart from its type (a Go method in another file
   *  from its struct): the type's bare name, whether it is exported, and the
   *  scope it attaches in (Go: the package directory), as the language
   *  decides them. */
  owner?: { name: string; exported: boolean; scope?: string };
  line: number;
  column?: number;
  endLine: number;
  isExported?: boolean;
  isAsync?: boolean;
  parameterCount: number;
  parameterNames: string[];
  /** Parameters left out of `parameterCount` because the language passes them
   *  as ambient scope (Go's `ctx context.Context`); absent when there are none. */
  ambientParameterNames?: string[];
  lineCount: number;
  complexity: number;
  /** Voting concern-group labels (empty = single-purpose); SRP reads these. */
  concernGroups: string[];
  /** The body's largest top-level blocks: where function-length says to split. */
  largestBlocks?: FunctionBlock[];
  /** JSDoc comment text, or null when absent (documentation rules read it). */
  jsDoc: string | null;
  /** A plain `//` comment sits on the line directly above the declaration
   *  (set only when there is one and no doc comment): the code is explained,
   *  just not in the form editors and doc tools show. */
  lineCommentAbove?: boolean;
  /** Return-type annotation (return-documentation reads this). */
  returnType?: string;
  /** Set when it declares no return type but returns a value (return-documentation reads this). */
  returnsValue?: boolean;
  /** True when an anonymous/inline callable (arrow or function expression used
   *  as a call argument, JSX value, or IIFE) — R1.1 skip. */
  isAnonymousOrCallback: boolean;
};

/** A class, with its methods and the class-level signals pre-computed. */
export type FileClassSymbol = {
  kind: 'class';
  file: string;
  name: string;
  line: number;
  column?: number;
  isExported?: boolean;
  extends?: string;
  /** The interface names this class `implements`, resolved in-repo by the
   *  resolution fact (Spec 69 R3 — class → what it implements). */
  implements?: string[];
  methodCount: number;
  /** Σ of method cyclomatic complexity (class-size's second threshold). */
  aggregateComplexity: number;
  /** The non-builtin `instanceof` target names in the class body (open-closed
   *  resolves these against repo declarations to skip Error subclasses). */
  instanceofTargets: string[];
  methods: FileMethodSymbol[];
  /** Where methods declared apart from this type attach (Go: its package
   *  directory); absent when the language declares methods inside the type. */
  methodScope?: string;
  /** JSDoc comment text, or null when absent (class-documentation reads it). */
  jsDoc: string | null;
  /** A plain `//` comment sits on the line directly above the declaration
   *  (set only when there is one and no doc comment): the code is explained,
   *  just not in the form editors and doc tools show. */
  lineCommentAbove?: boolean;
};

/** An interface, with the member-count / method-member signals pre-computed. */
export type FileInterfaceSymbol = {
  kind: 'interface';
  file: string;
  name: string;
  line: number;
  column?: number;
  /** The interface names this interface `extends`, resolved in-repo by the
   *  resolution fact (Spec 69 R3 — interface → what it extends). */
  extends?: string[];
  memberCount: number;
  /** True when any member is a method signature (interface-size's discriminator). */
  hasMethodMembers: boolean;
  /** Each documented member's doc comment, by member name: what `{@inheritDoc I.m}` resolves to. */
  memberDocs?: Record<string, string>;
};
