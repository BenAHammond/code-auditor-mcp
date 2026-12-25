/**
 * The language-neutral parts of receiver resolution: the per-file provenance
 * shapes the cross-file fixed point exchanges, the in-repo file set specifier
 * resolution reads, and the unproven-receiver wording. How a specifier resolves
 * is each language's (LanguageSupport.resolveImport).
 */

import path from 'node:path';
import { statSync } from 'node:fs';
import type { ProvenanceEvidence } from './provenance/provenance.js';

/** Per-file DB-provenanced identifiers, keyed by absolute file path. */
export type FileProvenance = Map<string, Map<string, ProvenanceEvidence>>;

/** Per-file set of exported names that are DB-provenanced. */
export type FileExports = Map<string, Set<string>>;

/** An import whose specifier could not be resolved to an in-repo file. */
export interface UnresolvedImport {
  importer: string;
  source: string;
  /** The local binding(s) the importer wanted from that module. */
  names: string[];
}

/**
 * A query-shaped call site (a member-expression call whose method is a DB or ORM
 * verb) whose receiver could be neither proven a DB handle nor proven a non-DB
 * value by the declaration resolution. This is the Spec 69 §10 S5a surface: the
 * receiver's DB-ness is *unknown*, so the call must report `cannot-fire` — never
 * `clean` — with the reason it could not be resolved.
 */
export interface UnprovenQueryReceiver {
  /** Absolute file path the call site is in. */
  file: string;
  /** 1-based line of the call expression. */
  line: number;
  /** The receiver chain text (everything left of the final method), e.g.
   *  `"db.prepare(\"SELECT 1\").bind"` for `db.prepare(…).bind(…).first()`. */
  receiver: string;
  /** The receiver's *root* identifier (the leftmost chain segment reached by
   *  descending through member *and* call expressions), e.g. `"db"`, `"env"`. */
  root: string;
  /** The DB/ORM method invoked, e.g. `"query"`, `"findMany"`. */
  method: string;
  /** Why the receiver could not be proven a handle or a non-handle. */
  reason: string;
}

/**
 * The in-repo file set a scoped (changed/files/git) run resolves specifiers
 * against. A scoped run parses only the scoped files, so the parsed-file set
 * answers "is this in the scope", not "is this in the repository": an import of
 * `../types.js` from a scoped file would read as naming no in-repo file merely
 * because `src/types.ts` was outside the diff. Membership here is the parsed set
 * first, then the file on disk — a regular file under `projectRoot`, outside
 * `node_modules` — which is the repository's own answer to the question.
 * Probes are memoized per path.
 *
 * Whole-repository runs never use this: there the parsed set IS the repository,
 * and their resolution is unchanged.
 */
class ScopedInRepoFiles extends Set<string> {
  private readonly probed = new Map<string, boolean>();

  constructor(parsed: Iterable<string>, private readonly projectRoot: string) {
    super(parsed);
  }

  override has(candidate: string): boolean {
    if (super.has(candidate)) return true;
    let hit = this.probed.get(candidate);
    if (hit === undefined) {
      hit = isRepositoryFile(candidate, this.projectRoot);
      this.probed.set(candidate, hit);
    }
    return hit;
  }
}

/** True when `candidate` is a regular file under `projectRoot`, not in `node_modules`. */
function isRepositoryFile(candidate: string, projectRoot: string): boolean {
  const rel = path.relative(projectRoot, candidate);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  if (rel.split(path.sep).includes('node_modules')) return false;
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * The file set specifier resolution reads as "in-repo". A whole-repository run
 * (or one with no project root) gets the parsed files as-is; a scoped run gets
 * the parsed files backed by the repository on disk ({@link ScopedInRepoFiles}).
 *
 * @param parsedFiles the absolute paths of the files this run parsed
 * @param scope `scoped` (the run's own declaration, `PhaseInfra.scoped`) and the
 *   project root the on-disk fallback is confined to
 * @returns the set `resolveSpecifier` should take as `filesByPath`
 */
export function inRepoFileSet(
  parsedFiles: Iterable<string>,
  scope: { scoped?: boolean; projectRoot?: string },
): ReadonlySet<string> {
  if (scope.scoped === true && scope.projectRoot) return new ScopedInRepoFiles(parsedFiles, scope.projectRoot);
  return new Set(parsedFiles);
}

/** A human-readable reason for an unproven receiver's cannot-fire disposition.
 *  The admission basis is now a real test, not a phrase: `queryShaped` is the
 *  `isQueryBuilderShape` result carried from the gate, so the tail names the
 *  mechanism that admitted the site (query-builder shape vs a static SQL argument)
 *  rather than asserting "query-shaped" unconditionally.
 *
 *  One function for both formats — the four historical copies (TS + Go, each in
 *  `receiverResolution.ts` and `receiverConsumers.ts`) were why a fabricated claim
 *  lived in all four and took four edits to fix. The only format-specific piece is
 *  the receiver/root/cause clause ({@link describeReceiverClause}); the tail and the
 *  closing "so its DB access is unseen" are shared.
 *
 * @param method the method name called on the receiver
 * @param queryShaped true when the site admitted via query-builder shape
 * @param clause the language's clause naming the receiver, its root and the cause
 * @returns the human-readable unproven-receiver reason string */
export function describeUnprovenReceiver(
  method: string,
  queryShaped: boolean,
  clause: string,
): string {
  const tail = queryShaped
    ? `\`.${method}()\` is query-shaped`
    : `\`.${method}()\` carries a SQL argument`;
  return `${clause}; ${tail}, so its DB access is unseen.`;
}
