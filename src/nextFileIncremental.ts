/**
 * Incremental `next-file` — snapshot + content-hash diff + per-analyzer merge.
 *
 * The refactoring loop (`code-audit next-file`) must not pay a full cold audit
 * on every call, or an agent calls it once and stops. This module seeds a full
 * audit once, persists a snapshot of (file → content hash + mtime + findings),
 * then on each warm call hashes the current file set, re-audits only what
 * changed, and merges per-analyzer.
 *
 * ## Per-analyzer cacheability (the crux of incremental correctness)
 *
 * Findings fall into three buckets, decided per analyzer rather than globally —
 * a uniform "cache everything" or "recompute everything" is wrong for one of
 * the three, and that is the part that silently corrupts a cached queue.
 *
 * | Bucket | Analyzers | On a warm call | Why it is safe |
 * |--------|-----------|----------------|----------------|
 * | **File-local** (cache per file) | solid, data-access, documentation, react, dry, schema-sql, schema-code, schema-prisma, schema-json, invariants | re-audit only changed/added files; unchanged files keep their cache | a finding on file F is a pure function of F's AST + the (session-stable) rules. `dry` cross-file findings are re-emitted from whichever file is (re)visited, so a still-broken file comes back. |
 * | **Corpus (DB-backed)** (recompute every call) | styles, conventions, cross-domain | recompute from the scoped audit's reducer output | these reducers read the persistent SQLite index (full corpus), not the scoped file list, so their scoped-run output is already full-corpus. |
 * | **Corpus (fact-based) — schema** (cache + escalate) | schema | reuse cached findings UNLESS a schema-definition file changed, in which case force a full re-seed | the known-tables catalog is built in-memory from the current run's visitor facts. A scoped run sees only scoped facts, so an unchanged migration's tables would vanish and query files would be falsely flagged `unknown-table`. The catalog can only change when a schema-definition file changes — detect that and re-seed; otherwise the cache is correct. |
 *
 * The two file-local caveats, documented rather than hidden:
 * - `invariants` is a Stage-3 reducer that runs per-file. Its `module-boundary`
 *   import resolution uses the *scope's* known-files set, so a warm re-audit of
 *   a changed file that imports an unchanged file can under-resolve a boundary.
 *   This is the same limitation the diff-scoped `changed` hook already has; the
 *   cold seed (full known-files) is the authoritative baseline.
 * - `schema` (fact-based) is the only analyzer that must NOT be recomputed from
 *   a scoped run; see the escalation rule above.
 *
 * ## Staleness is structural, not periodic
 *
 * The snapshot records a content hash AND mtime per file it covers. On every
 * call the current file set is hashed; if a file's content changed but its
 * mtime did not, the (mtime-based) diff missed a change and that is a hard
 * error — never a quiet re-seed. Same shape as the file-accounting balance
 * assertion.
 */

import { readFileSync, statSync, existsSync } from 'fs';
import { createHash } from 'crypto';
import { relative, resolve, join, isAbsolute } from 'path';

import { createAuditRunner } from './auditRunner.js';
import { CodeIndexDB } from './codeIndexDB.js';
import { resolveProjectConfig } from './config/configLoader.js';
import { discoverFilesDetailed } from './utils/fileDiscovery.js';
import type { Violation } from './types.js';

const SNAPSHOT_KEY = 'next-file:snapshot';

/**
 * Bump when a snapshot's cached fields change meaning and a stale cache can no
 * longer be trusted. Two severity renames have each bumped this: Spec-54 renamed
 * the third tier `high` → `advisory` (v1 → v2), and the advisory→high rename
 * undid that (v2 → v3). In both cases a stale snapshot cached severity values the
 * current SEVERITY_RANK no longer recognizes (they sort to `undefined` and are
 * invisible to the high bucket), so the snapshot must be re-seeded rather than
 * reused. Any future change that re-tiers a rule, renames a severity, or alters
 * a cached field's semantics bumps this — a stale cache reused silently is
 * exactly the split-brain this guard closes.
 */
export const SNAPSHOT_VERSION = 3;

/** Extensions that carry table/DDL definitions — a changed one can shift the catalog. */
const SCHEMA_DEFINITION_EXTENSIONS = new Set(['.sql', '.prisma']);

/**
 * True when any changed/added/deleted file is a `.sql`/`.prisma` table-definition
 * surface (DDL + Prisma models). Such a change can shift the known-tables catalog,
 * so it must escalate to a full re-seed *before* a scoped pass runs (defect #48:
 * running the scoped pass first would throw its result away when escalating).
 *
 * @param changed - Project-relative paths of files whose content changed.
 * @param added - Project-relative paths of newly added files.
 * @param deleted - Project-relative paths of deleted files.
 * @returns True when any of the three touches a `.sql`/`.prisma` definition surface.
 */
export function hasSchemaDefinitionChange(
  changed: string[],
  added: string[],
  deleted: string[],
): boolean {
  return [...changed, ...added, ...deleted].some((rel) =>
    SCHEMA_DEFINITION_EXTENSIONS.has(rel.slice(rel.lastIndexOf('.'))),
  );
}

/**
 * File-local analyzers: a finding on F is a pure function of F's AST (+ rules).
 * Cacheable per file. `dry` is a stage-2 visitor; its within-file findings are
 * file-local and its cross-file findings are re-emitted from whatever file is
 * (re)visited, so caching per file preserves the "a still-broken file comes
 * back" guarantee. `invariants` runs per-file (see module doc caveat).
 */
const FILE_LOCAL = new Set([
  'solid',
  'data-access',
  'documentation',
  'react',
  'dry',
  'schema-sql',
  'schema-code',
  'schema-prisma',
  'schema-json',
  'invariants',
]);


/**
 * Full-corpus-only reducers: they short-circuit with `notRunReason` on a scoped
 * run (see the `context.isScoped` guards in `pipelineAdapters.ts`), so a warm
 * re-audit produces *no* findings for them — not "empty", but "not run". Replacing
 * the cached findings with the scoped run's empty output would silently drop every
 * `dependency-graph` / `api-contract` / `schema-validator` finding on each warm
 * call. Their cached findings are therefore preserved on a merge (best-effort:
 * they reflect the last full audit; a full re-seed refreshes them).
 */
const FULL_CORPUS_ONLY = new Set(['dependency-graph', 'api-contract', 'schema-validator']);

/** Per-file record in the snapshot: content hash + mtime for the staleness gate. */
export interface FileRecord {
  hash: string;
  mtimeMs: number;
}

/**
 * Persisted state of the incremental `next-file` loop: each file's hash and
 * mtime plus the cached findings split into file-local, corpus and schema
 * buckets. Stored in the index meta table and refreshed on every warm call.
 */
export interface NextFileSnapshot {
  version: number;
  projectRoot: string;
  files: Record<string, FileRecord>;
  visitorFindings: Record<string, Violation[]>;
  corpusFindings: Violation[];
  schemaFindings: Violation[];
}

/**
 * Sorted changed, added and deleted file paths between a snapshot's file set
 * and the current one. Returned by `diffFiles`.
 */
export interface FileDiff {
  changed: string[];
  added: string[];
  deleted: string[];
}

/**
 * Why `assertNoStaleFiles` refuses a cached snapshot: content changed while
 * the mtime stayed the same, or a file left the discovered set but still
 * exists on disk.
 */
export type StalenessReason = 'mtime-preserved-content-change' | 'missing-on-disk';

/**
 * One file that makes the cached `next-file` snapshot unsafe to reuse, with
 * the reason. Returned by `assertNoStaleFiles`; any such entry is a hard
 * error.
 */
export interface StalenessViolation {
  file: string;
  reason: StalenessReason;
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Hash + stat every file, keyed by project-relative path.
 *
 * @param files - File paths to hash (absolute or project-relative).
 * @param projectRoot - Project root used to resolve relative paths.
 * @param onProgress - Optional callback invoked with the count of files done.
 * @returns Map of project-relative path to content hash and mtime.
 */
export function hashAndStatFiles(
  files: string[],
  projectRoot: string,
  onProgress?: (done: number) => void,
): Record<string, FileRecord> {
  const out: Record<string, FileRecord> = {};
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const abs = isAbsolute(file) ? file : join(projectRoot, file);
    try {
      out[relative(projectRoot, abs)] = {
        hash: sha256(readFileSync(abs)),
        mtimeMs: statSync(abs).mtimeMs,
      };
    } catch {
      // Unreadable (deleted between discovery and hash) — excluded from the set.
    }
    // Report progress periodically (hashing a large corpus is a non-trivial
    // tail on the seed); every file is cheap, but a 500-file stride keeps the
    // callback overhead negligible.
    if (onProgress && (i % 500 === 0 || i === files.length - 1)) {
      onProgress(i + 1);
    }
  }
  return out;
}

/**
 * Diff the current file set against the snapshot's recorded set.
 *
 * @param snapshotFiles - The snapshot's recorded file records.
 * @param current - The freshly hashed current file set.
 * @returns Changed, added, and deleted file paths (sorted).
 */
export function diffFiles(
  snapshotFiles: Record<string, FileRecord>,
  current: Record<string, FileRecord>,
): FileDiff {
  const changed: string[] = [];
  const added: string[] = [];
  const deleted: string[] = [];

  for (const [rel, rec] of Object.entries(current)) {
    const prev = snapshotFiles[rel];
    if (!prev) added.push(rel);
    else if (prev.hash !== rec.hash) changed.push(rel);
  }
  for (const rel of Object.keys(snapshotFiles)) {
    if (!(rel in current)) deleted.push(rel);
  }

  // Sort for deterministic output.
  changed.sort();
  added.sort();
  deleted.sort();
  return { changed, added, deleted };
}

/**
 * Structural staleness check. Returns violations that must hard-error rather
 * than quietly proceeding with stale cache:
 *
 *  - `mtime-preserved-content-change`: a file's content hash changed but its
 *    mtime did not — an mtime-based diff would have missed this change.
 *  - `missing-on-disk`: a file left the current set but still exists on disk —
 *    discovery missed it, and dropping its findings would be silent data loss.
 *
 * @param snapshotFiles - The snapshot's recorded file records.
 * @param current - The freshly hashed current file set.
 * @param projectRoot - Project root used to probe on-disk existence.
 * @returns Staleness violations that must hard-error rather than proceed stale.
 */
export function assertNoStaleFiles(
  snapshotFiles: Record<string, FileRecord>,
  current: Record<string, FileRecord>,
  projectRoot: string,
): StalenessViolation[] {
  const out: StalenessViolation[] = [];
  for (const [rel, prev] of Object.entries(snapshotFiles)) {
    const cur = current[rel];
    if (!cur) {
      if (existsSync(join(projectRoot, rel))) {
        out.push({ file: rel, reason: 'missing-on-disk' });
      }
      continue;
    }
    if (prev.hash !== cur.hash && prev.mtimeMs === cur.mtimeMs) {
      out.push({ file: rel, reason: 'mtime-preserved-content-change' });
    }
  }
  return out;
}

/** A structural view of one analyzer result (violations only). */
export interface AnalyzerResultLike {
  violations: Violation[];
}

/**
 * Audit findings partitioned by cacheability: file-local findings keyed by
 * relative path, corpus (DB-backed) findings and schema findings. Returned by
 * `splitFindings`.
 */
export interface SplitResult {
  visitorFindings: Record<string, Violation[]>;
  corpusFindings: Violation[];
  schemaFindings: Violation[];
}

/**
 * Split an audit result into file-local / corpus-DB / schema-fact buckets.
 *
 * @param analyzerResults - Map of analyzer name to its result (violations).
 * @param projectRoot - Project root used to relativize finding file paths.
 * @returns Findings partitioned into visitor, corpus, and schema buckets.
 */
export function splitFindings(
  analyzerResults: Record<string, AnalyzerResultLike>,
  projectRoot: string,
): SplitResult {
  const visitorFindings: Record<string, Violation[]> = {};
  const corpusFindings: Violation[] = [];
  const schemaFindings: Violation[] = [];

  for (const [name, ar] of Object.entries(analyzerResults)) {
    const vs = ar.violations || [];
    if (FILE_LOCAL.has(name)) {
      for (const v of vs) {
        // A finding's file may be absolute or project-relative (invariants report
        // `src/x.ts`): resolve it against the project root, never this process's
        // cwd, so the key is the same wherever the daemon was started from.
        const rel = relative(projectRoot, resolve(projectRoot, v.file || ''));
        (visitorFindings[rel] = visitorFindings[rel] || []).push(v);
      }
    } else if (name === 'schema') {
      schemaFindings.push(...vs);
    } else {
      // CORPUS_DB or unknown — recompute each warm call (safe: DB-backed).
      corpusFindings.push(...vs);
    }
  }

  return { visitorFindings, corpusFindings, schemaFindings };
}

/**
 * Input to `mergeFindings`: cached and freshly audited findings for each
 * bucket plus the changed, added and deleted file lists of the warm call.
 */
export interface MergeInput {
  cachedVisitor: Record<string, Violation[]>;
  freshVisitor: Record<string, Violation[]>;
  /** Cached corpus findings from the previous snapshot (needed to preserve
   *  full-corpus-only analyzers that a scoped run cannot recompute). */
  cachedCorpus: Violation[];
  freshCorpus: Violation[];
  freshSchema: Violation[];
  changed: string[];
  added: string[];
  deleted: string[];
}

/**
 * Result of `mergeFindings`: the merged file-local, corpus and schema findings
 * and their flattened union.
 */
export interface MergeOutput {
  visitorFindings: Record<string, Violation[]>;
  corpusFindings: Violation[];
  schemaFindings: Violation[];
  all: Violation[];
}

/**
 * Merge cached per-file findings with fresh scoped results. Unchanged files
 * keep their cache; changed/added files are overwritten (including to empty —
 * a fixed file must not fall back to its stale cache); deleted files drop.
 * Corpus-DB findings are replaced wholesale (they are full-corpus and the scoped
 * run recomputes them from the persistent index); full-corpus-only findings
 * (dependency-graph/api-contract/schema-validator) are preserved from the cache
 * because a scoped run short-circuits them. Schema findings are passed through
 * (the caller decides cache-vs-re-seed).
 *
 * @param input - Cached and fresh findings plus the change set to merge.
 * @returns Merged visitor, corpus, and schema findings (plus the flattened `all`).
 */
export function mergeFindings(input: MergeInput): MergeOutput {
  const drop = new Set([...input.deleted, ...input.changed, ...input.added]);

  const visitorFindings: Record<string, Violation[]> = {};
  for (const [rel, vs] of Object.entries(input.cachedVisitor)) {
    if (!drop.has(rel)) visitorFindings[rel] = vs;
  }
  for (const rel of [...input.changed, ...input.added]) {
    visitorFindings[rel] = input.freshVisitor[rel] || [];
  }

  // Recomputable corpus findings come from the scoped run; full-corpus-only
  // analyzers (which the scoped run skipped) keep their cached findings.
  const corpusFindings = [
    ...input.freshCorpus,
    ...input.cachedCorpus.filter((v) => FULL_CORPUS_ONLY.has(v.analyzer ?? '')),
  ];
  const schemaFindings = input.freshSchema;
  const all = [
    ...Object.values(visitorFindings).flat(),
    ...corpusFindings,
    ...schemaFindings,
  ];
  return { visitorFindings, corpusFindings, schemaFindings, all };
}

/**
 * Result of `runNextFile`: the refreshed snapshot, the merged violations,
 * whether this was a cold seed, and the summary.
 */
export interface RunNextFileResult {
  snapshot: NextFileSnapshot;
  violations: Violation[];
  cold: boolean;
  summary: NextFileSummary;
}

/**
 * Severity counts, per-category counts and top issue types computed from the
 * merged `next-file` violation set.
 */
export interface NextFileSummary {
  totalViolations: number;
  criticalIssues: number;
  severe: number;
  high: number;
  violationsByCategory: Record<string, number>;
  topIssues: Array<{ type: string; count: number }>;
}

/**
 * Compute a summary from a merged violation set (cached + fresh).
 *
 * @param violations - The merged violation set to summarize.
 * @returns Severity counts, per-category counts, and top issues.
 */
export function summarizeViolations(violations: Violation[]): NextFileSummary {
  let criticalIssues = 0;
  let severe = 0;
  let high = 0;
  const violationsByCategory: Record<string, number> = {};
  for (const v of violations) {
    if (v.severity === 'critical') criticalIssues++;
    else if (v.severity === 'severe') severe++;
    else if (v.severity === 'high') high++;
    const cat = v.analyzer || 'other';
    violationsByCategory[cat] = (violationsByCategory[cat] || 0) + 1;
  }
  const topIssues = Object.entries(violationsByCategory)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 5)
    .map(([type, count]) => ({ type, count }));
  return { totalViolations: violations.length, criticalIssues, severe, high, violationsByCategory, topIssues };
}

/** The three-violation arrays flattened into one, in a stable order. */
function flatten(s: NextFileSnapshot): Violation[] {
  return [...Object.values(s.visitorFindings).flat(), ...s.corpusFindings, ...s.schemaFindings];
}

/** Build a snapshot from a full-audit result split. */
function seedSnapshot(root: string, files: Record<string, FileRecord>, split: SplitResult): NextFileSnapshot {
  return {
    version: SNAPSHOT_VERSION,
    projectRoot: root,
    files,
    visitorFindings: split.visitorFindings,
    corpusFindings: split.corpusFindings,
    schemaFindings: split.schemaFindings,
  };
}

/**
 * Orchestrate one `next-file` call. Cold (no snapshot) → full audit + seed.
 * Warm → hash current set, assert no stale files, re-audit only changed/added,
 * merge, and persist the refreshed snapshot. A warm call that touches a
 * schema-definition file escalates to a full re-seed (the schema catalog can
 * only be rebuilt correctly from the full corpus).
 *
 * @param options - Project root (and optional config name) for the run.
 * @returns Snapshot, merged violations, cold flag, and summary.
 */
export async function runNextFile(options: {
  projectRoot: string;
  configName?: string;
}): Promise<RunNextFileResult> {
  const root = resolve(options.projectRoot || process.cwd());

  // Load config (walk-up) so discovery matches what the audit actually sees.
  const { config } = await resolveProjectConfig(root);

  const discovered = await discoverFilesDetailed(root, {
    includePaths: config.includePaths,
    excludePaths: config.excludePaths,
  });
  const current = hashAndStatFiles(discovered.files, root);

  const db = CodeIndexDB.getInstance(undefined, root);
  await db.initialize();
  const raw = db.meta.getMeta(SNAPSHOT_KEY);
  const snapshot: NextFileSnapshot | null = raw ? (JSON.parse(raw) as NextFileSnapshot) : null;

  // Shared full-audit-and-seed (cold path + schema escalation).
  const fullSeed = async (): Promise<RunNextFileResult> => {
    const runner = createAuditRunner({ projectRoot: root, configName: options.configName });
    const result = await runner.run();
    const split = splitFindings(result.analyzerResults, root);
    const seeded = seedSnapshot(root, current, split);
    db.meta.setMeta(SNAPSHOT_KEY, JSON.stringify(seeded));
    return { snapshot: seeded, violations: flatten(seeded), cold: true, summary: summarizeViolations(flatten(seeded)) };
  };

  if (!snapshot || snapshot.version !== SNAPSHOT_VERSION) {
    // Missing, or seeded under an older model (e.g. a v1 snapshot that cached
    // `high` severity before Spec-54's `high`→`advisory` rename, or a v2 snapshot
    // that cached `advisory` before the advisory→high rename). Re-seed so cached
    // severity values are re-emitted at the current tiers rather than silently
    // reused — a stale tier would sort to `undefined` and read as no high.
    return fullSeed();
  }

  const diff = diffFiles(snapshot.files, current);
  const stale = assertNoStaleFiles(snapshot.files, current, root);
  if (stale.length > 0) {
    const detail = stale
      .map((s) => `${s.file}: ${s.reason}`)
      .join('; ');
    throw new Error(
      `next-file: structural staleness check failed — the diff missed a change. ` +
        `Refusing to proceed with a stale cache. ${detail}`,
    );
  }

  if (diff.changed.length === 0 && diff.added.length === 0 && diff.deleted.length === 0) {
    // Nothing changed — reuse the cached queue wholesale.
    return { snapshot, violations: flatten(snapshot), cold: false, summary: summarizeViolations(flatten(snapshot)) };
  }

  // Schema catalog hazard: the known-tables catalog is rebuilt in-memory from a
  // run's visitor facts, so a scoped run only sees the tables *changed* files
  // define. A `.sql`/`.prisma` file is the authoritative table-definition surface
  // (DDL + Prisma models); any change to one can shift the catalog, so escalate
  // BEFORE the scoped pass. Running the scoped pass first would throw its result
  // away when escalating — the double-pipeline that made next-file ~96s (defect
  // #48). The daemon's `core.ts` mirrors this pre-check.
  if (hasSchemaDefinitionChange(diff.changed, diff.added, diff.deleted)) {
    return fullSeed();
  }

  const scopeFiles = [...diff.changed, ...diff.added].map((rel) => join(root, rel));
  const runner = createAuditRunner({
    projectRoot: root,
    configName: options.configName,
    scope: scopeFiles,
  });
  const result = await runner.run();
  const fresh = splitFindings(result.analyzerResults, root);

  // Code-file ORM table definitions (drizzle/`pgTable` in a `.ts` file) also feed
  // the catalog, and there is no cheap extension pre-check for those. A scoped
  // run's `tableCatalog` holds only the tables *changed* files define, so a
  // non-empty catalog here means a table definition may have shifted — escalate.
  const schemaCatalogTouched = (result.metadata?.tableCatalog?.length ?? 0) > 0;
  if (schemaCatalogTouched) {
    return fullSeed();
  }

  const merged = mergeFindings({
    cachedVisitor: snapshot.visitorFindings,
    freshVisitor: fresh.visitorFindings,
    cachedCorpus: snapshot.corpusFindings,
    freshCorpus: fresh.corpusFindings,
    freshSchema: snapshot.schemaFindings,
    changed: diff.changed,
    added: diff.added,
    deleted: diff.deleted,
  });

  const refreshed: NextFileSnapshot = {
    version: SNAPSHOT_VERSION,
    projectRoot: root,
    files: current,
    visitorFindings: merged.visitorFindings,
    corpusFindings: merged.corpusFindings,
    schemaFindings: merged.schemaFindings,
  };
  db.meta.setMeta(SNAPSHOT_KEY, JSON.stringify(refreshed));
  return { snapshot: refreshed, violations: merged.all, cold: false, summary: summarizeViolations(merged.all) };
}
