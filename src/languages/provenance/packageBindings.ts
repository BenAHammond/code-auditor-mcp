/**
 * The binding shapes a package-scoped language (Go) hands the shared receiver
 * provenance: how each name in a file or package is declared, as a
 * serializable projection that may outlive the file's syntax tree. Shared
 * code carries these between files; the language's own classifier reads them.
 */
import type { LanguageAdapter } from '../types.js';
import type { ProvenanceEvidence } from '../../facts/provenanceEvidence.js';

/** How a name is bound in a file's scope. */
export type PackageBindingKind =
  | 'import'
  | 'variable'
  | 'parameter'
  | 'field'
  | 'function'
  | 'method'
  | 'type'
  | 'const';

/**
 * A serializable projection of a value/initializer expression: the node type,
 * its text, and the `function` / `operand` / `type` children the classifier
 * reads, to a bounded depth. Holds no live node ("no AST outlives its file").
 */
export interface ValueShape {
  readonly type: string;
  readonly text: string;
  readonly function?: ValueShape | null;
  readonly operand?: ValueShape | null;
  readonly typeNode?: ValueShape | null;
}

/** How one name is declared. */
export interface PackageBinding {
  kind: PackageBindingKind;
  /** Import source path (kind === 'import'). */
  source?: string;
  /** Type-annotation text (variable / parameter / field). */
  typeText?: string;
  /** Return-type text (function / method), e.g. `(*sql.DB, error)`. */
  returnTypeText?: string;
  /** Initializer / value expression (variable / field), serializable. */
  value?: ValueShape;
  /** The start offset of the function that declares it, for a parameter or
   *  local; absent at package level. Its values resolve in that function. */
  scope?: number;
}

/**
 * Per-file resolution inputs a package-scoped classifier reads. `adapter` and
 * `sourceCode` are needed only by extraction; classification is a pure
 * function of the serializable maps.
 */
export interface PackageResolutionEnv {
  provenance: ReadonlyMap<string, ProvenanceEvidence>;
  bindings: ReadonlyMap<string, PackageBinding>;
  /** package-name → import path (e.g. `sql` → `database/sql`). */
  imports: ReadonlyMap<string, string>;
  adapter?: LanguageAdapter;
  sourceCode?: string;
  /** Package-scope declarations from *other* files in the same package. */
  packageBindings?: ReadonlyMap<string, PackageBinding>;
  /** The start offset of the function a name is used in: its parameters and
   *  locals are looked up before the file's first binding of that name. */
  scope?: number;
}
