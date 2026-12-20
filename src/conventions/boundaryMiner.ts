/**
 * Mine module boundaries the code already keeps: directory A never imports
 * directory B, although B imports A from several files. Over the import
 * graph's resolved edges (`import_specifiers`, the same resolution the rule
 * engine judges module-boundary rules by), so a mined boundary holds under
 * the engine as written.
 *
 * Candidates are directories with at least `minFiles` source files in their
 * subtree (the project root itself excluded); a pair is never
 * ancestor/descendant. A boundary A ↛ B is kept when files in B import A from
 * at least `minImporters` distinct files and no file in A imports B. Only the
 * outermost kept boundary is reported: src/lib ↛ src/ui implies every pair
 * nested inside it.
 */
import path from 'node:path';
import type { SqliteDatabase } from '../sqlite/types.js';
import type { Convention, ConventionMiningConfig } from '../types.js';

/** One resolved import: the importing file and the file it resolves to (absolute). */
export interface ImportEdge {
  from: string;
  to: string;
}

/** Thresholds for {@link mineModuleBoundaries}. */
export interface BoundaryThresholds {
  /** Least source files a directory's subtree holds to be a side of a boundary. */
  minFiles: number;
  /** Least distinct files on the other side that must import the guarded side. */
  minImporters: number;
}

/** The thresholds production mining uses. */
export const DEFAULT_BOUNDARY_THRESHOLDS: BoundaryThresholds = { minFiles: 20, minImporters: 5 };

/** Every directory above `file` up to, not including, `root`. */
function ancestors(file: string, root: string): string[] {
  const out: string[] = [];
  for (let dir = path.dirname(file); dir.startsWith(root + path.sep); dir = path.dirname(dir)) out.push(dir);
  return out;
}

/** Whether `outer` is `inner` or one of its ancestors. */
function encloses(outer: string, inner: string): boolean {
  return inner === outer || inner.startsWith(outer + path.sep);
}

/**
 * The boundaries the code keeps, as convention rows (domain `module-boundary`).
 * @param files - Every source file the index holds (absolute).
 * @param edges - Resolved imports between project files (absolute).
 * @param root - The project root (absolute).
 * @param thresholds - Size and evidence thresholds.
 * @returns One row per outermost kept boundary: antecedent must not import consequent.
 */
export function mineModuleBoundaries(
  files: readonly string[], edges: readonly ImportEdge[], root: string, thresholds: BoundaryThresholds = DEFAULT_BOUNDARY_THRESHOLDS,
): Convention[] {
  const size = new Map<string, number>();
  for (const f of new Set(files)) for (const d of ancestors(f, root)) size.set(d, (size.get(d) ?? 0) + 1);
  const candidate = (d: string): boolean => (size.get(d) ?? 0) >= thresholds.minFiles;
  // importers.get(a).get(b): the files under `a` that import something under `b`.
  const importers = new Map<string, Map<string, Set<string>>>();
  for (const { from, to } of edges) {
    const fromDirs = ancestors(from, root).filter(candidate);
    const toDirs = ancestors(to, root).filter(candidate);
    for (const a of fromDirs) {
      for (const b of toDirs) {
        if (encloses(a, b) || encloses(b, a)) continue;
        let row = importers.get(a);
        if (!row) importers.set(a, (row = new Map()));
        let set = row.get(b);
        if (!set) row.set(b, (set = new Set()));
        set.add(from);
      }
    }
  }
  // B imports A from enough files and A never imports B → A must not import B.
  const kept: Array<{ guarded: string; forbidden: string; importers: Set<string> }> = [];
  for (const [b, row] of importers) {
    for (const [a, set] of row) {
      if (set.size >= thresholds.minImporters && !(importers.get(a)?.get(b)?.size)) kept.push({ guarded: a, forbidden: b, importers: set });
    }
  }
  const depth = (d: string): number => d.split(path.sep).length;
  kept.sort((x, y) => depth(x.guarded) + depth(x.forbidden) - depth(y.guarded) - depth(y.forbidden) || y.importers.size - x.importers.size || x.guarded.localeCompare(y.guarded) || x.forbidden.localeCompare(y.forbidden));
  const outermost: typeof kept = [];
  for (const k of kept) {
    if (!outermost.some((o) => encloses(o.guarded, k.guarded) && encloses(o.forbidden, k.forbidden))) outermost.push(k);
  }
  return outermost.map((k): Convention => {
    const exemplar = [...k.importers].sort()[0];
    return {
      domain: 'module-boundary',
      rule_id: 'conventions/module-boundary',
      antecedent: k.guarded,
      consequent: k.forbidden,
      pattern: null,
      directory: k.guarded,
      file_path: null,
      line: null,
      support: k.importers.size,
      total_cases: k.importers.size,
      confidence: 1,
      exemplar_file: exemplar ?? null,
      exemplar_line: null,
      hash: null,
    } as Convention;
  });
}

/**
 * Whether the index holds an import graph to mine boundaries from. `index sync`
 * indexes functions only; the graph is written by an audit's pipeline. Without
 * it, "no boundary" means "not mined", which callers must say, not imply.
 * @param db - The code index.
 * @returns True when at least one import row exists.
 */
export function hasImportGraph(db: SqliteDatabase): boolean {
  return Boolean(db.prepare('SELECT 1 FROM import_specifiers LIMIT 1').get());
}

/**
 * {@link mineModuleBoundaries} over the index: files from `functions` and
 * `import_specifiers`, edges from `internal-resolved` import rows.
 * @param db - The code index.
 * @param _config - Mining config (boundaries use their own thresholds).
 * @param projectRoot - The project root; without it nothing is mined.
 * @returns The boundary rows.
 */
export function mineModuleBoundariesFromDb(db: SqliteDatabase, _config: ConventionMiningConfig, projectRoot?: string): Convention[] {
  if (!projectRoot) return [];
  const root = path.resolve(projectRoot);
  const files = (db.prepare('SELECT DISTINCT file_path FROM functions UNION SELECT DISTINCT file_path FROM import_specifiers').all() as Array<{ file_path: string }>).map((r) => r.file_path);
  const edges = (db.prepare("SELECT file_path, resolved_path FROM import_specifiers WHERE classification = 'internal-resolved' AND resolved_path IS NOT NULL").all() as Array<{ file_path: string; resolved_path: string }>)
    .map((r) => ({ from: r.file_path, to: r.resolved_path }));
  return mineModuleBoundaries(files, edges, root);
}
