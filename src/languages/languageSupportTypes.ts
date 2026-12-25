/**
 * The interfaces each language implements for the phase's per-language
 * concerns (see `phase/languageSupport.ts`, the one table that picks an
 * implementation by language). Types only.
 */
import type { FunctionIndexFact } from '../facts/functionIndex.js';
import type { ImportedCall } from '../facts/calls.js';
import type { PackageImport } from '../facts/imports.js';

/** Resolve a call a function makes to the functions it reaches (by declared
 *  types and imports, per language: `buildGoCallResolver`, `buildTsCallResolver`). */
export type CallResolver = (call: string, caller: FunctionIndexFact) => readonly FunctionIndexFact[];

/** One language's reader of the deprecation notes imported calls resolve to. */
export interface DeprecationNotes {
  /**
   * The deprecation note of the declaration an imported call resolves to.
   * @param file - The calling file's absolute path.
   * @param call - The imported call.
   * @returns The note (possibly empty), or null when the declaration is not deprecated.
   */
  noteFor(file: string, call: ImportedCall): string | null;
}

/** One language's judge of package imports against the manifests that govern them. */
export interface DependencyJudgement {
  /**
   * The package an import names that its manifest does not declare, with the
   * manifest that was read (null when the language has one manifest per module
   * and the message need not name it), or null when the import is declared,
   * exempt, or cannot be judged.
   * @param file - The importing file's absolute path.
   * @param imp - The import.
   * @param projectRoot - The audited root, for naming the manifest relative to it.
   * @returns The undeclared package and its manifest, else null.
   */
  undeclared(file: string, imp: PackageImport, projectRoot: string): { name: string; manifest: string | null } | null;
}

/** What a language proves about a SQL site's unproven values from validators
 *  imported from other modules. */
export interface GuardSurface {
  /**
   * @param file - The file of the SQL site.
   * @param names - The site's unproven-value tokens.
   * @returns True when every token names an imported validator.
   */
  settles(file: string, names: readonly string[]): boolean;
}

/**
 * A language's package ecosystem, as the manifest staleness self-check reads
 * it: the manifest a project declares its dependencies in, how to read the
 * names out of it, and the database packages our resolution lists name.
 */
export interface PackageEcosystem {
  /** A short id for the ecosystem (`ts`, `go`), reported with each stale entry. */
  readonly id: string;
  /** The manifest's file name at the project root (`package.json`, `go.mod`). */
  readonly manifest: string;
  /**
   * The dependency names a manifest declares.
   * @param text - The manifest's text.
   * @returns The declared names; throws when the text is not a manifest.
   */
  dependencies(text: string): string[];
  /** The database packages the language's resolution lists name. */
  readonly databasePackages: ReadonlySet<string>;
}
