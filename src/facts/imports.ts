/**
 * Plain facts about a file's import statements and loop-call sites, as each language's reader projects them.
 */

/**
 * One import statement, the serializable projection of the adapter's
 * `ImportInfo` (types.ts) — `source` plus the 1-based start position. The
 * `duplicate-import` rule groups by `(file, source)`: the legacy
 * `checkDuplicateImports` ran per AST, so two files importing the same module
 * once are NOT duplicates — only repeats within one file are. `specifiers` is
 * not projected (no migrated rule reads it; `conventions/import-form`, which
 * does, stays on the legacy path and reads source text via `parseFileImports`).
 *
 * `alias` is the Go local import name (`import f "os"` → `f`, `import . "x"` →
 * `.`, `import _ "embed"` → `_`), `null`/absent for an unnamed import. The
 * Go `import-style` rule reads `alias === '.'` (dot-import detection); the
 * TypeScript producers leave it absent (TS has no Go-style local name — its
 * import shape is `import-form`'s concern).
 */
export type ImportFact = {
  file: string;
  source: string;
  line: number;
  column: number;
  alias?: string | null;
  /**
   * True for a TypeScript `import type …` statement. A type-only import is a
   * separate declaration kind (erases at compile time, no runtime binding), so
   * `duplicate-import` groups on this and never counts a type-only import as a
   * duplicate of a value import of the same module.
   */
  isTypeOnly?: boolean;
};

/** One call a loop makes once per item of some data (Go; see languages/go/loopCalls.ts). */
export type LoopCallFact = {
  file: string;
  /** 1-based position of the callee. */
  line: number;
  column: number;
  /** The callee as written, without whitespace: `s.Store.Get`, `load`. */
  call: string;
  /** 1-based line of the innermost loop repeating the call. */
  loopLine: number;
  /** How many loops repeat it. */
  depth: number;
};
