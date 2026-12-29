/**
 * Plain facts about where values in a file come from (within-file provenance, receiver activity, bindings), as the provenance readers project them.
 */

import type { GoPackageBinding } from './packageBindings.js';

/**
 * One file's within-file-provenance projection, as the `within-file-provenance`
 * producer serializes it (Spec 70 Item 4 / Item 3). This is the *extract* half
 * of the TS/Go within-file-provenance split — everything the fixed point reads,
 * projected with no AST and no live node — so the corpus `receiver-provenance`
 * producer can re-derive a file's DB-provenanced names without re-parsing it.
 *
 * Keyed by binding scope (`fileScoped`: the file's own bindings;
 * `packageScoped`: bindings shared across a package), the same two receiver
 * models a language picks in its registry entry, so the corpus producer
 * rehydrates the projection into the matching `classify` input. The descriptor pieces (`ExpressionDescriptor`,
 * `PropagationRule`, `ClassCall`) are reused *as* the serializable projection:
 * they are already closed object-literal `type`s with no `interface`/`Map`/`Set`
 * member, so they satisfy §4's `Serializable` as-is (the `GoPackageValueDescriptor`
 * parallel exists only because `GoValueDescriptor` is an `interface`). The two
 * non-serializable members of `FileScopedProvenanceExtract` — `seeds`
 * (`Map<string, ProvenanceEvidence>`) and `localFunctions` (`Set<string>`) — and
 * the two `interface`s (`OwnCall`, `ProvenanceEvidence`) are projected here as
 * arrays and `type` aliases respectively.
 */
export type WithinFileProvenanceFact =
  | { readonly file: string; readonly format: 'typescript' | 'tsx' | 'javascript'; readonly fileScoped: FileScopedProvenanceProjection }
  | { readonly file: string; readonly format: 'go'; readonly packageScoped: PackageScopedProvenanceProjection };

/**
 * The serializable projection of `ProvenanceEvidence` (`provenance.ts`) — an
 * object-literal `type`, not the `interface` it projects, so it satisfies §4.
 * `reason` carries the `ProvenanceReason` union; the rehydrator casts it back
 * (it is a string literal at runtime, so the cast is lossless).
 */
export type ProvenanceEvidenceFact = {
  readonly identifier: string;
  readonly reason: ProvenanceReason;
  readonly source: string;
  readonly chain: readonly string[];
  readonly packageName?: string;
  /** `ProvenanceEvidence.callResultIsData` — a data-returning function wrapper. */
  readonly callResultIsData?: true;
  /** `ProvenanceEvidence.sqlParams` — a wrapper's SQL parameter positions. */
  readonly sqlParams?: readonly number[];
};

/** The serializable projection of `OwnCall` (`fileScopedProvenance.ts`). */
export type WithinFileOwnCall = {
  readonly callee: ExpressionDescriptor | null;
  readonly isD1Rest: boolean;
  /** `OwnCall.sqlParam` — the parameter sent as a member call's SQL argument. */
  readonly sqlParam?: number;
};

/**
 * The per-file receiver-resolution inputs the corpus-side `dbProvenanced`
 * re-derivation needs beyond the within-file extract (Spec 70 Item 4, step 3):
 * the TS binding environment (`identifyHandle` reads it for declaration
 * resolution), the R3 sites (`applyR3FromSites` re-folds `identifyHandle` over
 * them once the cross-file seed is known), and the DB-shaped activity set
 * (`passesFileGate`'s `dbActivity` signal — provenance-free, so it must be
 * extracted while the AST lives, not re-derived). Go files carry none of these:
 * their binding/import env is already in the Go arm of `within-file-provenance`
 * and `go-package-bindings`, and both `collectDbActivity` and `extractR3Sites`
 * return empty for Go, so this fact is TS-family-only.
 */
export type ReceiverActivityFact = {
  readonly file: string;
  readonly format: 'typescript' | 'tsx' | 'javascript';
  readonly bindings: readonly TsBindingFact[];
  readonly r3Sites: readonly ReceiverActivityR3Site[];
  readonly dbActivity: readonly string[];
};

/** One TS binding projected serializable: the `Binding` interface's fields as a
 *  closed object-literal `type` (`ValueDescriptor` is already a serializable
 *  `type`). */
export type TsBindingFact = {
  readonly name: string;
  readonly kind: BindingKind;
  readonly source?: string;
  readonly importKind?: ImportKind;
  /** A renamed named import's exported name (`Binding.importedName`). */
  readonly importedName?: string;
  readonly typeText?: string;
  /** A destructured parameter's member path inside `typeText` (`Binding.typePath`). */
  readonly typePath?: readonly string[];
  readonly value?: ValueDescriptor;
  /** A function binding's declared return type (`Binding.returnTypeText`). */
  readonly returnTypeText?: string;
  /** The binding's enclosing scope (start byte offset of the enclosing function,
   *  `0` for top-level). Carried so the corpus-side classifier can key bindings
   *  on scope rather than name alone. */
  readonly scope?: number;
};

/** How the provenance was established. */
export type ProvenanceReason = 'package' | 'binding' | 'propagation' | 'fallback' | 'wrapper' | 'module' | 'sql-argument';

/** How a name is bound in the file's scope chain. */
export type BindingKind =
  | 'import'
  | 'variable'
  | 'parameter'
  | 'field'
  | 'function'
  | 'class'
  | 'type';

/**
 * An AST-free, serializable description of an expression (await, new, call, identifier,
 * member access and so on). Provenance propagation rules read it instead of walking the
 * tree.
 */
export type ExpressionDescriptor =
  | { readonly kind: 'await'; readonly operand: ExpressionDescriptor | null }
  | { readonly kind: 'new'; readonly ctorName: string | null }
  | { readonly kind: 'call'; readonly callee: ExpressionDescriptor | null; readonly args: readonly ExpressionDescriptor[] }
  | { readonly kind: 'identifier'; readonly name: string }
  | {
      readonly kind: 'member';
      readonly receiver: ExpressionDescriptor | null;
      readonly property: string | null;
      /**
       * Full source text of this member node (`getNodeText`). `getMemberExpressionReceiver`
       * returns the *full text* of a compound receiver (`env.DB` → "env.DB", `this.db` →
       * "this.db"), and that text cannot be reconstructed from the structural chain once
       * `this`/`super` collapse to `unproven` — so it is folded here, provenance-free,
       * exactly like `isD1Rest` and `new.ctorName`.
       */
      readonly text: string;
    }
  | { readonly kind: 'unproven' }; // residue — literal/object/array/this/super/anything

/** The serializable TS-family extract projection. */
export type FileScopedProvenanceProjection = {
  readonly seeds: readonly ProvenanceEvidenceFact[];
  readonly bindings: readonly TsBindingFact[];
  readonly localFunctions: readonly string[];
  readonly propagationRules: readonly PropagationRule[];
  readonly wrapperFunctions: readonly {
    readonly name: string;
    readonly ownCalls: readonly WithinFileOwnCall[];
    /** The parameter positions the body sends as SQL (`wrapperSqlParams`); omitted when none. */
    readonly sqlParams?: readonly number[];
    /** Bare calls passing the function's own parameters (`forwardingCalls`); omitted when none. */
    readonly forwards?: readonly { readonly callee: string; readonly paramArgs: readonly (number | null)[] }[];
  }[];
  readonly wrapperClasses: readonly { readonly name: string; readonly classCalls: readonly ClassCall[] }[];
  readonly returningFunctions: readonly { readonly name: string; readonly returnExprs: readonly ExpressionDescriptor[] }[];
  readonly interfaceFields: readonly InterfaceFieldFact[];
  /** Present when the file is a module (a top-level `import` or `export`, `export {}` included). */
  readonly isModule?: true;
  /** The interfaces and type aliases a top-level `declare global {}` declares, with their
   *  fields; omitted when none. */
  readonly globalInterfaceFields?: readonly InterfaceFieldFact[];
};

/**
 * The serializable Go extract projection: the full per-file binding env
 * `buildGoBindingEnv` produces (imports + parameters + short-vars + fields +
 * functions + types — *not* the package-scope `go-package-bindings` set), keyed
 * as name→binding pairs. `GoPackageBinding` already projects the full
 * `GoBinding` union (`GoPackageBindingDetail.kind` is the 7-member
 * `GoPackageBindingKind`), so the same projection carries a file-local binding
 * (parameter/short-var/field) with no narrowing.
 */
export type PackageScopedProvenanceProjection = {
  readonly imports: readonly { readonly name: string; readonly source: string }[];
  readonly bindings: readonly GoPackageBinding[];
};

/** The serializable projection of `R3Site` (`provenance.ts`, an `interface`). */
export type ReceiverActivityR3Site = {
  readonly root: string;
  readonly receiver: string;
  readonly method: string;
  readonly sqlArgument: string;
  readonly thisField: boolean;
  readonly thisHeritage: string | null;
};

/** How an import binding's specifier was written (Spec 70 criterion 10). A
 *  default/namespace import's local name is arbitrary (it is the package's
 *  handle), while a named import's name is the handle only when the manifest
 *  lists it. */
export type ImportKind = 'default' | 'named' | 'namespace';

/**
 * A serializable description of a binding's initializer/value expression,
 * extracted from the AST while it lives so a binding can outlive its file
 * without carrying a tree-sitter node (Spec 70 — no AST outliving its file).
 *
 * Classification (which depends on the file's provenance + bindings, unknown at
 * extraction time) is deferred to {@link classifyValue}; the descriptor carries
 * only names and structure, never a node.
 */
export type ValueDescriptor =
  | { readonly kind: 'literal' }
  | { readonly kind: 'identifier'; readonly name: string }
  | { readonly kind: 'new'; readonly ctorName: string | null }
  | {
      readonly kind: 'call';
      readonly calleeKind: 'identifier' | 'member' | 'other';
      readonly calleeName: string | null;
      readonly receiverRoot: string | null;
    }
  | {
      readonly kind: 'member';
      readonly root: string | null;
      /** The member chain after the root (`env.BOARD` → `['BOARD']`), or absent
       *  when a segment is not a plain identifier. Classification resolves the
       *  root *through this path*: `env.BOARD` is not `env`. */
      readonly path?: readonly string[];
    }
  | { readonly kind: 'as'; readonly typeText: string | null; readonly operand: ValueDescriptor | null }
  | { readonly kind: 'unwrap'; readonly operand: ValueDescriptor | null }
  | { readonly kind: 'function' }
  | { readonly kind: 'other' };

/**
 * The serializable projection of `extractInterfaceFields` (`receiverRoot.ts`) —
 * one interface/type-alias name → its declared field name → type-text pairs, for
 * the member-chain resolution arm (Spec 70 decision B3). `interface Env { DB:
 * D1Database }` projects as `{ name: 'Env', fields: [{ name: 'DB', typeText:
 * 'D1Database' }] }`.
 */
export type InterfaceFieldFact = {
  readonly name: string;
  readonly fields: readonly { readonly name: string; readonly typeText: string }[];
};

/** A single-file propagation rule, projected in AST pre-order. */
export type PropagationRule =
  | { readonly kind: 'variable-declarator'; readonly names: readonly string[]; readonly value: ExpressionDescriptor | null }
  | { readonly kind: 'default-parameter'; readonly name: string; readonly value: ExpressionDescriptor }
  | { readonly kind: 'class-field'; readonly field: string; readonly value: ExpressionDescriptor }
  | { readonly kind: 'member-assignment'; readonly field: string; readonly value: ExpressionDescriptor };

/** One `new`/call expression inside a wrapper class body (nested classes/functions excluded). */
export type ClassCall =
  | { readonly kind: 'new'; readonly ctorName: string | null }
  | { readonly kind: 'call'; readonly callee: ExpressionDescriptor | null; readonly isD1Rest: boolean };

/** A single binding: how a name is declared in a file. */
export interface Binding {
  kind: BindingKind;
  /** Import source specifier (kind === 'import'). */
  source?: string;
  /** How an import was written (kind === 'import'): default / named / namespace.
   *  Absent on older/foreign bindings, read as `named` by the classifier. */
  importKind?: ImportKind;
  /** The name the module exports, when a named import renames it
   *  (`import { a as b }` → `a`). Absent when the local name is the export. */
  importedName?: string;
  /** Type-annotation text (variable / parameter / field / function return). */
  typeText?: string;
  /** For a name destructured from a typed parameter (`{ form }: Props`), the
   *  member path inside `typeText` that the name holds (`['form']`). The name's
   *  type is `typeText`'s member at this path, not `typeText` itself. */
  typePath?: readonly string[];
  /** Initializer / value expression, as a serializable descriptor (variable /
   *  field). Never a live AST node — the binding may outlive its file's tree. */
  value?: ValueDescriptor;
  /** A function declaration's declared return type (`: Promise<Board>`). Kept
   *  apart from `typeText`, which is the type *of the name*: a function name is
   *  not its return value. Read when a variable is bound to a call of it. */
  returnTypeText?: string;
  /**
   * The binding's enclosing scope — the start byte offset of the enclosing
   * function (`range[0]`), `0` for top-level. Two same-named bindings in
   * different functions are distinct bindings, not a collision; a flat
   * name-keyed map collapses them, so the classifier keys on scope when a
   * reference's scope is known. Absent on older/foreign bindings (read as
   * scope-agnostic by the classifier — falls back to the flat lookup).
   */
  scope?: number;
}
