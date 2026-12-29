/**
 * Why an identifier is believed to hold a database handle, and how that belief
 * was reached. Shared by the TypeScript provenance analyzer
 * (src/languages/provenance/provenance.ts, which re-exports these) and the Go resolver
 * (src/languages/go/goResolution.ts); kept in the languages layer because the
 * languages layer must not import the analyzers.
 */

export type { ProvenanceReason } from './provenance.js';
import type { ProvenanceReason } from './provenance.js';


/**
 * Why an identifier is treated as a database handle: the reason kind, a human-readable
 * source, the propagation chain and, when known, the package it traces to.
 */
export interface ProvenanceEvidence {
  identifier: string;
  reason: ProvenanceReason;
  /** Human-readable source of provenance, e.g. "import from better-sqlite3" */
  source: string;
  /** Chain of propagation — each hop records the intermediate identifier */
  chain: string[];
  /**
   * The npm package the handle traces to (base name, no subpath — `pg`, not
   * `pg/lib`), when its provenance names one — set for a package-import seed
   * and carried through propagation. This is the *structured* counterpart of
   * `source` (which is a human label): it is what `resolveSiteDialect` reads to
   * derive a per-call-site SQL dialect (`pg` → postgresql) instead of parsing
   * the label. Absent for wrapper / type-annotation / in-repo-module evidence,
   * which names no package.
   */
  packageName?: string;
  /**
   * The member paths under this root that the evidence actually proves, when it
   * proves less than the root itself. Set only by the SQL-argument credit (R3):
   * `env.DB.prepare("SELECT …")` proves the receiver `env.DB`, so `env` is
   * credited with `memberPaths: [['DB']]` — `env.BOARD` (a Durable Object
   * namespace) and `env` itself are not proven by it. Absent means the root and
   * everything under it are proven (a package import, a wrapper, a propagation,
   * or `db.prepare("SELECT …")` where the receiver is the root).
   */
  memberPaths?: readonly (readonly string[])[];
  /**
   * Set on a function wrapper (its body performs a DB operation) that is not
   * shown to return a handle: no `return` hands back a DB construction (`new
   * Database()`, `drizzle(env.DB)`, a provenanced identifier). A call to it
   * yields the rows its DB work produced, not a handle, so propagation does not
   * credit the variable bound to the call's result. Carried across an import of
   * the wrapper. Absent means a call's result inherits the evidence as before.
   */
  callResultIsData?: true;
  /**
   * Set on a function wrapper whose parameters reach a SQL sink in its body: the
   * zero-based positions of the parameters it sends to the database as SQL (a
   * `sql` key in the init argument of a D1 REST fetch). A bare call to the
   * wrapper is checked at these argument positions only — the SQL is read there,
   * not at its handle or value arguments. Carried across an import of the
   * wrapper. Absent means no SQL parameter is known.
   */
  sqlParams?: readonly number[];
}
