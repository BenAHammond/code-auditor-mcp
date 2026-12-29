/**
 * Spec 38 R5 — rule-ID alias map.
 *
 * Rule identity is baked into the baseline fingerprint
 * (`buildFingerprintInput`), so renaming or removing a rule silently
 * reshuffles "known" vs "new". This module is the migration path:
 *
 *   - A **rename** records the old ID → new ID, and `canonicalRuleId()`
 *     reverses it (new → old) so a baseline written before the rename still
 *     matches after it.
 *   - A **removal** records a *tombstone* — `to: null` with a reason — so a
 *     stale reference to the dead ID reports *why* it was removed instead of
 *     surfacing as an unexplained resolved/known finding.
 *
 * Already paid for here:
 *   - `naming-convention` → `table-naming-convention` (rename).
 *   - `direct-sql` and `unknown-column` were deleted outright (tombstones).
 * Each invalidated existing baselines with no migration path.
 */

/**
 * Where a retired rule ID now points: its replacement rule ID, or `null` for a rule
 * removed with no replacement, plus the reason.
 */
export interface RuleAlias {
  /**
   * The current rule ID this old ID maps to, or `null` for a tombstone
   * (a genuine removal with no replacement).
   */
  to: string | null;
  /** Human-readable reason — required for tombstones, informative for renames. */
  reason: string;
}

/**
 * Retired rule IDs → their replacement or tombstone.
 *
 * This is the single source of truth for rule-identity migration. Adding an
 * alias (or a tombstone) is a required part of renaming or removing a rule —
 * the registry test fails on a prior-release rule ID absent from both
 * {@link RULE_REGISTRY} and this map.
 */
const SOLID_PREFIX_RENAME_REASON =
  'Prefixed with solid/ to match the namespace used by solid/class-size and solid/method-complexity.';

/** Retired rule ids, each mapped to the rule that replaced it. */
export const RULE_ALIASES: Record<string, RuleAlias> = {
  // Rename: naming-convention → table-naming-convention (schema analyzer).
  // Disambiguates the schema table-naming check from conventions/naming.
  'naming-convention': {
    to: 'table-naming-convention',
    reason:
      'Renamed to table-naming-convention to disambiguate the schema table-naming check from conventions/naming.',
  },
  // Tombstones: the dependency-graph "suggestion" rules. Each emitted at no
  // file and line 0, so the hook-contract guard dropped every finding — none
  // ever reached a report or baseline. Their remedy text now rides on the
  // parent finding's `resolution`.
  'break-cycles': {
    to: null,
    reason: 'Removed — never reported (unanchored). The remedy is the resolution of circular-dependency.',
  },
  'reduce-coupling': {
    to: null,
    reason: 'Removed — never reported (unanchored). The remedy is the resolution of tight-coupling.',
  },
  'review-orphans': {
    to: null,
    reason: 'Removed — never reported (unanchored). The remedy is the resolution of orphaned-nodes.',
  },
  // Tombstone: direct-sql — genuine removal, no replacement.
  'direct-sql': {
    to: null,
    reason:
      'Removed — superseded by sql-injection-risk (taint-aware) and unfiltered-query (raw SQL without a WHERE).',
  },
  // Tombstone: unknown-column — genuine removal, no replacement.
  'unknown-column': {
    to: null,
    reason:
      'Removed — column-level unknown detection never shipped; unknown-table (table-level) covers the same gap.',
  },
  // Rename: bare SOLID rule IDs → solid/-prefixed (task #5 — rule-ID normalization).
  // The analyzer and registry emitted 5 of 7 SOLID rules without the `solid/`
  // prefix that solid/class-size and solid/method-complexity already carried.
  'open-closed': {
    to: 'solid/open-closed',
    reason:
      SOLID_PREFIX_RENAME_REASON,
  },
  'single-responsibility': {
    to: 'solid/single-responsibility',
    reason:
      SOLID_PREFIX_RENAME_REASON,
  },
  // Rename: sql-injection → dynamic-sql-construction (Spec-49).
  // The old ID claimed "SQL injection" but the schema analyzer's regex only
  // detected dynamic SQL string construction at query()/execute() call sites
  // without establishing attacker-controlled taint. The honest name is the
  // vector it measures; taint-aware injection detection is sql-injection-risk.
  'sql-injection': {
    to: 'dynamic-sql-construction',
    reason:
      'Renamed to dynamic-sql-construction — the schema analyzer detects SQL string built via interpolation/concatenation (the injection vector), not the taint that "injection" asserts; taint-aware detection lives in sql-injection-risk.',
  },
  // Rename: interface-segregation → interface-size (Spec-49).
  // The old ID claimed to detect the Interface Segregation Principle ("clients
  // forced to depend on methods they do not use") from a raw member count.
  // Member count is a size reading, not a segregation reading; the honest ISP
  // computation (client-usage sets) needs the call graph. What remains is the
  // size signal under an honest name.
  'interface-segregation': {
    to: 'interface-size',
    reason:
      'Renamed to interface-size — a member count is a size reading, not an Interface Segregation reading (true ISP client-usage detection needs the call graph).',
  },
  'solid/interface-segregation': {
    to: 'interface-size',
    reason:
      'Renamed to interface-size — a member count is a size reading, not an Interface Segregation reading (true ISP client-usage detection needs the call graph).',
  },
  // NOTE: `liskov-substitution` is deliberately NOT aliased here. The Go analyzer
  // emits bare `liskov-substitution` as a *live* rule ("method calls panic()"),
  // distinct from the TS `solid/liskov-substitution` ("override throws"). Bare is
  // therefore a current registry key, not a retired name — a rename alias here
  // would assert a split identity and fail the Spec 38 R5 registry test.
  'dependency-inversion': {
    to: null,
    reason:
      'Removed — the concrete-instantiation signal does not isolate genuine Dependency Inversion violations; it fires on value objects/DTOs and factory-builder patterns where the concrete type is itself the abstraction.',
  },
  // Rename: cross-domain/transaction-boundary → cross-domain/multi-table-write (Spec-49).
  // The old ID asserted a transaction boundary the code never computes — it only
  // counts distinct write targets (schema_usage write rows), with no
  // BEGIN/COMMIT/savepoint/transaction-API detection. Writing to many tables is a
  // real signal; the honest name is the write fan-out it measures.
  'cross-domain/transaction-boundary': {
    to: 'cross-domain/multi-table-write',
    reason:
      'Renamed to cross-domain/multi-table-write — the detector counts distinct write targets, not a transaction boundary (no BEGIN/COMMIT/transaction-API parsing exists); "transaction boundary" was the overclaim.',
  },
  // Rename: cross-domain/validation-bypass → cross-domain/no-validator-reachable (Spec-49).
  // The old ID asserted a "validation bypass" and the message asserted "is not
  // validated", but the code only computes BFS reachability — whether a writer
  // reaches a validator function within a bounded call depth while peers do.
  // Reachability is not "the input was validated" (inline validation is invisible
  // to BFS), and "bypass" implies deliberate circumvention the code never
  // establishes. The honest name is the reachability result it measures.
  'cross-domain/validation-bypass': {
    to: 'cross-domain/no-validator-reachable',
    reason:
      'Renamed to cross-domain/no-validator-reachable — the detector computes BFS reachability to a validator within a bounded depth, not a "validation bypass" and not "the input was not validated"; the honest claim is the reachability result.',
  },
  // ── 4.1.0 removal — ten cannot-fire rules (see applicability.ts) ──────────
  // Each of these shipped in the registry but had no reachable emission site:
  // either a legacy alias, or a predicate reading a field no extractor ever
  // populated. Removed outright rather than kept as standing cannot-fire
  // findings. Tombstoned so a stale reference reports *why* it was removed.
  'file-error': {
    to: null,
    reason:
      'Removed — schema file read errors route to state.errors, never to a file-error violation (no emission site).',
  },
  'field-mismatch': {
    to: null,
    reason:
      'Removed — legacy alias; the schema validator emits schema-field-mismatch, never field-mismatch.',
  },
  'constraint-mismatch': {
    to: null,
    reason:
      'Removed — extractSchemas never populates FieldConstraints, the input this rule read, so it could not fire.',
  },
  'version-mismatch': {
    to: null,
    reason:
      'Removed — extractSchemas never populates the version field, the input this rule read, so it could not fire.',
  },
  'api-type-mismatch': {
    to: null,
    reason:
      'Removed — extractEndpoints/extractAPICalls never populate responseSchema/expectedResponseType/deprecated, so it could not fire.',
  },
  'missing-endpoint': {
    to: null,
    reason:
      'Removed — method/URL were derived from function names (a name proxy), not real endpoint/call extraction.',
  },
  'api-extra-field': {
    to: null,
    reason:
      'Removed — no emission site; the field-set comparison was never implemented.',
  },
  'api-missing-field': {
    to: null,
    reason:
      'Removed — no emission site; the field-set comparison was never implemented.',
  },
  'method-mismatch': {
    to: null,
    reason:
      'Removed — the HTTP verb was derived from function names (a name proxy), not real route/call extraction.',
  },
  'auth-mismatch': {
    to: null,
    reason:
      'Removed — extractEndpoints never set authentication, the input this rule read, so it could not fire.',
  },
  // ── Spec 68 removal — three rules whose measurement did not isolate a real defect ──
  // `dependency-inversion` fired on any non-builtin `new PascalCaseType()`, which
  // flags value objects, DTOs, and factory-builder patterns (the concrete type is
  // the abstraction the caller is meant to depend on) as DIP violations. `hub-nodes`
  // fired only through out-degree outliers that were name-collision artifacts, and
  // `split-responsibilities` was its action form with no independent predicate.
  'solid/dependency-inversion': {
    to: null,
    reason:
      'Removed — the concrete-instantiation signal does not isolate genuine Dependency Inversion violations; it fires on value objects/DTOs and factory-builder patterns.',
  },
  'hub-nodes': {
    to: null,
    reason:
      'Removed — the out-degree-outlier heuristic fired on name-collision artifacts, not genuine hub architecture.',
  },
  'split-responsibilities': {
    to: null,
    reason:
      'Removed — the action form of hub-nodes; no independent predicate of its own.',
  },
};

/**
 * Canonicalize a rule ID for fingerprinting.
 *
 * Maps a **new** rule ID back to the **old** ID that a pre-rename baseline
 * recorded, so existing baselines survive a rename without reshuffling known
 * vs new. Returns the input unchanged when no reverse mapping exists (and for
 * old IDs that are already canonical).
 *
 * @param rule - The rule ID to canonicalize.
 * @returns The pre-rename ID when a reverse mapping exists, else the input unchanged.
 */
export function canonicalRuleId(rule: string): string {
  if (!rule) return rule;
  for (const [oldId, alias] of Object.entries(RULE_ALIASES)) {
    if (alias.to === rule) return oldId;
  }
  return rule;
}

/**
 * Resolve a rule ID's alias status.
 *
 * Returns `{ status: 'current' }` for a live ID, `{ status: 'renamed', to, reason }`
 * for a renamed ID, `{ status: 'removed', reason }` for a tombstone, and
 * `{ status: 'unknown' }` otherwise. Consumed by `rules-check` and
 * `print-config` so a human or agent querying a retired ID sees the reason.
 *
 * @param rule - The rule ID to resolve.
 * @returns The alias status of the rule ID.
 */
export function describeRuleId(rule: string):
  | { status: 'current' }
  | { status: 'renamed'; to: string; reason: string }
  | { status: 'removed'; reason: string }
  | { status: 'unknown' } {
  const alias = RULE_ALIASES[rule];
  if (!alias) return { status: 'unknown' };
  if (alias.to === null) return { status: 'removed', reason: alias.reason };
  return { status: 'renamed', to: alias.to, reason: alias.reason };
}
