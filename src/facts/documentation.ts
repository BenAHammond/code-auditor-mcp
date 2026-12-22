/**
 * Documentation facts beyond symbols: exported values, file and package
 * headers, and declarations with their attached doc comment and the
 * language's doc conventions. Plain, serializable data (see
 * specs/layered-facts.md).
 */

/**
 * One value a TypeScript/JavaScript module exports under its own name that is
 * not a function (an exported `const`/`let`/`var`, or a local one listed in
 * `export { … }`), with its declaration's JSDoc. `value-documentation` reads it.
 */
export type ExportedValueFact = {
  file: string;
  name: string;
  line: number;
  column: number;
  /** The declaration's JSDoc text, or null when it has none. */
  jsDoc: string | null;
  /** A plain `//` comment sits on the line directly above the declaration
   *  (set only when there is one and no doc comment): the code is explained,
   *  just not in the form editors and doc tools show. */
  lineCommentAbove?: boolean;
  /** Set when it has no doc comment of its own but sits in an unbroken run
   *  (no blank line or other statement) under a comment on an earlier value of
   *  the run, which doc tools attach to that value only: that value's name. */
  sharedDocOn?: string;
  /** A framework the file's package depends on loads this export by name and
   *  defines its meaning (Next's `onRequestError`, a page's `dynamic`). */
  frameworkDefined: boolean;
};

/**
 * One file's leading documentation, and the unit the language documents with
 * it: a TypeScript file documents itself (a `@fileoverview`-style header); a
 * Go file documents its package, once per package (`// Package name …`).
 */
export type FileHeaderFact = {
  file: string;
  /** The trimmed leading comment text, or null when the file has none. */
  headerDoc: string | null;
  /** What the header documents: this file, or its package. */
  unitKind: 'file' | 'package';
  /** The unit's key (the file path, or the package directory). */
  unit: string;
  /** The unit's name for messages (the file path, or the package name). */
  unitName: string;
  /** This file's header documents its unit, by the language's convention. */
  documentsUnit: boolean;
  /** Whether this file belongs to the unit's documentation (a Go `_test.go`
   *  file is not part of the package go/doc documents). */
  inUnit: boolean;
  /** Whether the language expects this documentation when the project sets no
   *  `fileHeaders` option (a Go package comment is standard; a TypeScript file
   *  header is not). */
  expectedByDefault: boolean;
  /** The comment that would document the unit, for messages (`// Package name …`). */
  remedy?: string;
  /** How messages name the unit when "Package '<unitName>'" would be wrong
   *  (a Go command: `package main`, named by its directory). */
  unitLabel?: string;
};

/**
 * One top-level declaration with the doc comment the language attaches to it
 * (Go: go/doc's attachment, its own comment else its declaration group's).
 */
export type DeclarationDocFact = {
  file: string;
  kind: 'function' | 'method' | 'type' | 'value';
  /** The declaration as the language names it in messages (`function`, `var`, `const`). */
  noun: string;
  /** The declared name (a value spec with several names: its first). */
  name: string;
  line: number;
  column: number;
  exported: boolean;
  /** A method's receiver base type name (`*Store` → `Store`) and whether it is exported. */
  receiver?: string;
  receiverExported?: boolean;
  /** A type's underlying kind. */
  typeKind?: 'struct' | 'interface' | 'other';
  /** The documenting comment's text, or null when there is none. */
  doc: string | null;
  /** Set when it has no doc comment of its own but is a spec in an unbroken run
   *  (no blank line or other statement) under a comment on an earlier spec of
   *  the run that names it, which doc tools attach to that value only: that value's name. */
  sharedDocOn?: string;

  /** The line of the enclosing declaration: specs sharing it form one block. */
  declLine: number;
  /** True for a spec of a parenthesized declaration that carries its own doc
   *  comment (the form of such a group's comment is not judged). */
  groupDoc: boolean;
  /** The language's convention for how a doc comment opens: with the declared
   *  name, or with the name after an optional article ("A Store …"). Absent
   *  when the language has none. */
  opensWithName?: 'name' | 'name-after-article';
};

/** What the remedy for a doc comment that does not open with its name needs to know. */
export interface MisformedDoc {
  readonly name: string;
  /** The comment's first words, as written. */
  readonly opening: string;
  /** The convention allows a leading article (`A`, `An`, `The`) before the name. */
  readonly allowArticle: boolean;
  /** A later line of the same comment opens with the name: text written for
   *  something else runs into it with no blank line between. */
  readonly nameOnLaterLine?: boolean;
}
