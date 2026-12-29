/**
 * Spec 50 — `DaemonCore`: the daemon's heart. Owns the store and the pipeline
 * (R1); the LSP and Unix-socket faces are adapters over it.
 *
 * The core reuses the Spec 41 incremental machinery wholesale: `hashAndStatFiles`
 * / `diffFiles` / `splitFindings` / `mergeFindings` from `nextFileIncremental.ts`.
 * The seed is a full `runAudit` (the same entry `code-audit audit` uses,
 * so counts match — acceptance 10); a warm re-audit is a scoped dispatch merged
 * per-analyzer, exactly the `next-file` warm path made continuous.
 *
 * Concurrency (R5) uses the Spec 41 lease: a `findings_ledger_runs` row with
 * `status='running'`, PID + hostname + start-time, heartbeated. A second daemon
 * that cannot bind the socket (Face B) exits; a crashed daemon's lease is
 * reclaimed by the next start via `reclaimStaleRunning`.
 */

import { EventEmitter } from 'node:events';
import { watch, statSync, existsSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { createAuditRunner } from '../auditRunner.js';
import { CodeIndexDB } from '../codeIndexDB.js';
import { PACKAGE_VERSION } from '../constants.js';
import { resolveDaemonStallPath } from '../dataPaths.js';
import {
  createLedgerRun,
  writeAuditToLedger,
  patchLedgerRun,
  reclaimStaleRunning,
  detectRunInput,
} from '../ledger.js';
import { resolveProjectConfig } from '../config/configLoader.js';
import { discoverFilesDetailed, isDiscoverable } from '../utils/fileDiscovery.js';
import { initParsers, LanguageRegistry } from '../languages/index.js';
import {
  hashAndStatFiles,
  diffFiles,
  splitFindings,
  mergeFindings,
  hasSchemaDefinitionChange,
  SNAPSHOT_VERSION,
  type FileRecord,
  type NextFileSnapshot,
} from '../nextFileIncremental.js';
import type { AuditConfig, AuditProgress, Violation, RuleCoverage } from '../types.js';
import {
  type DaemonStatus,
  type DaemonState,
  type DaemonDiagnosticsResult,
  type DaemonFindingsResult,
  type DaemonSeedPhase,
} from './types.js';

/** Daemon lease TTL (longer than the 30s audit-job lease: a long-lived idle process). */
const DAEMON_LEASE_TTL_MS = Number(process.env.CODE_AUDITOR_DAEMON_LEASE_TTL_MS) || 60_000;

/** Debounce window for coalescing a burst of watcher events into one re-audit. */
const WATCH_DEBOUNCE_MS = 300;

/** Clamp for `retryAfterMs` so it is never absurdly short or long. */
const RETRY_AFTER_MIN_MS = 250;
const RETRY_AFTER_MAX_MS = 30_000;

/** Seed phases, in completion order. Each is priced on its own observed rate. */
type SeedPhase = DaemonSeedPhase;

/** Files/reducer progress counters the retry-ETA math derives from. */
interface SeedProgress {
  filesIndexed: number;
  filesTotal: number;
  sourceTotal: number;
  orphanTotal: number;
}

/**
 * Settings for constructing the daemon core: the project, idle and seed timeouts, and
 * callbacks fired on state and findings changes.
 */
export interface DaemonCoreOptions {
  projectRoot: string;
  configName?: string;
  idleTimeoutMs: number;
  /** The longest the first full audit may run; past it the daemon records a stall and exits. Unset: no limit. */
  seedTimeoutMs?: number;
  /** The daemon log a recorded stall names. */
  stallLogPath?: string;
  /** Called whenever the observable state changes (indexing→ready, etc.). */
  onState?: (state: DaemonState) => void;
  /** Called whenever the findings set is updated (seed or warm re-audit). */
  onFindings?: (snapshot: NextFileSnapshot) => void;
}

/**
 * The daemon's heart: owns the store and the audit pipeline and emits state and
 * findings events that the LSP and Unix-socket faces translate for their clients.
 */
export class DaemonCore extends EventEmitter {
  readonly projectRoot: string;
  private readonly configName?: string;
  private readonly idleTimeoutMs: number;

  private status: DaemonStatus = 'starting';
  private snapshot: NextFileSnapshot | null = null;
  private progress: SeedProgress = { filesIndexed: 0, filesTotal: 0, sourceTotal: 0, orphanTotal: 0 };
  private seedStartedAt = 0;

  // Phase machine for `retryAfterMs`: the seed runs files → reducers → derived →
  // finalize, and each phase is priced on its own observed rate so the estimate
  // covers time-to-ready (never collapsing to "done" during the reducer tail).
  private phase: SeedPhase = 'files';
  private phaseCurrent = 0;
  private phaseTotal = 0;
  private phaseStartedAt = 0;
  private orphanStartedAt = 0;
  private seenOrphan = false;

  private db: CodeIndexDB | null = null;
  private leaseRunId: string | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private watcher: ReturnType<typeof watch> | null = null;
  private watchDebounce: NodeJS.Timeout | null = null;
  private pendingWatchPaths = new Set<string>();

  private reindexing = false;
  private lastActivityAt = Date.now();
  private readonly seedDeadline: SeedDeadline;
  private activeConnections = 0;
  private shutdownRequested = false;
  private config: AuditConfig | null = null;

  /**
   * Creates a core bound to a project root, config name, and idle timeout.
   * @param options - Project root, config name, idle timeout, and event callbacks.
   */
  constructor(options: DaemonCoreOptions) {
    super();
    this.projectRoot = path.resolve(options.projectRoot);
    this.configName = options.configName;
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.seedDeadline = new SeedDeadline(this.projectRoot, options.seedTimeoutMs, options.stallLogPath ?? null);
    if (options.onState) this.on('state', options.onState);
  }

  /** Called by each face when a client connects/disconnects (idle tracking). */
  registerConnection(): void {
    this.activeConnections++;
    this.markActivity();
  }
  /** Called by each face when a client disconnects, decrementing the active count. */
  unregisterConnection(): void {
    this.activeConnections = Math.max(0, this.activeConnections - 1);
    this.markActivity();
  }

  /**
   * Faces call this on any client activity so the idle timer resets (R5). Only
   * client contact counts: not the daemon's own seed or re-audits, and not a file
   * change the watcher sees, or a daemon nobody asks lives as long as the tree changes.
   */
  markActivity(): void {
    this.lastActivityAt = Date.now();
  }

  /**
   * Build the observable state snapshot: status, progress, and the retry hint.
   * @returns The current daemon state for clients.
   */
  getState(): DaemonState {
    const state: DaemonState = {
      status: this.status,
      retryAfterMs: null,
      throughputUnknown: false,
    };
    if (this.status === 'indexing' || this.status === 'reindexing') {
      state.progress = {
        ...this.progress,
        phase: this.phase,
        phaseCurrent: this.phaseCurrent,
        phaseTotal: this.phaseTotal,
      };
      state.retryAfterMs = this.deriveRetryAfterMs();
      state.throughputUnknown = state.retryAfterMs === null;
    }
    return state;
  }

  /**
   * R3/R6 — derive `retryAfterMs` from observed progress across the seed's whole
   * lifetime (files → reducers → derived → finalize), never a constant. Each
   * phase is priced on its own observed rate; at a phase boundary the rate is
   * unknown yet, so the value clamps conservatively instead of collapsing to
   * "done" while work remains.
   */
  private deriveRetryAfterMs(): number | null {
    const now = Date.now();
    if (this.phase === 'files') {
      return deriveFilesEta(now, this.seedStartedAt, this.progress, this.orphanStartedAt);
    }
    return derivePhaseEta(now, this.phase, this.phaseCurrent, this.phaseTotal, this.phaseStartedAt);
  }

  /** Map pipeline + local progress events onto the phase machine (R3). */
  private onSeedProgress(p: AuditProgress): void {
    this.seedDeadline.check(this.progress?.filesTotal ?? 0);
    const ph = p.phase;
    if (ph === 'stage2') {
      // File-level numerator — the pipeline also emits stage1 parse-failure
      // events, but stage2's `current` is the authoritative (monotonic) file
      // index, so track it exclusively and take a max for safety.
      this.progress.filesIndexed = Math.max(this.progress.filesIndexed, p.current ?? 0);
      this.assertSourceBeforeOrphan(p);
      // Detect the source→orphan boundary (ordering invariant: source yields first).
      if (this.orphanStartedAt === 0 && this.progress.sourceTotal > 0 && this.progress.filesIndexed >= this.progress.sourceTotal) {
        this.orphanStartedAt = Date.now();
      }
      this.setPhase('files', this.progress.filesIndexed, this.progress.filesTotal);
    } else if (ph === 'stage3') {
      this.setPhase('reducers', p.current ?? 0, p.total ?? 0);
    } else if (ph === 'stage4') {
      this.setPhase('derived', p.current ?? 0, p.total ?? 0);
    } else if (ph === 'stage4-complete') {
      // Pipeline is done; the daemon's own finalize (hash + persist) and any
      // audit-runner post-pipeline awaits remain. Enter the finalize phase with
      // no priced unit so the estimate clamps conservatively rather than
      // reporting "done" at the end of the reducer tail.
      this.setPhase('finalize', 0, 0);
    } else if (ph === 'finalize') {
      this.setPhase('finalize', p.current ?? 0, p.total ?? 0);
    }
    // Ignore stage1 / stage1-complete / stage2-complete and any unknown phase.
    this.emitState();
  }

  private setPhase(next: SeedPhase, current: number, total: number): void {
    if (next !== this.phase) {
      this.phase = next;
      this.phaseStartedAt = Date.now();
    }
    this.phaseCurrent = current;
    this.phaseTotal = total;
  }

  /**
   * Ordering invariant (R3 accuracy guard): stage 1 yields source files before
   * orphans. The two-population split above interprets `filesIndexed` as "source
   * done up to `sourceTotal`, then orphans" — a future reorder that interleaved
   * the two loops would silently corrupt the estimate. Assert it loudly: throw
   * the moment a source file is reported after an orphan has been seen.
   */
  private assertSourceBeforeOrphan(p: AuditProgress): void {
    if (p.file == null) return;
    const isSource = LanguageRegistry.getInstance().getAdapterForFile(p.file) !== null;
    if (!isSource) {
      this.seenOrphan = true;
    } else if (this.seenOrphan) {
      throw new Error(
        `code-auditor daemon: stage-1 ordering violated — source file ${p.file} ` +
        `yielded after orphan files; the two-population retryAfterMs estimate is invalid`,
      );
    }
  }

  /**
   * All current findings + R4 stale-file report.
   * @returns The findings snapshot with the stale-file report.
   */
  getFindings(): DaemonFindingsResult {
    const staleFiles = this.checkStaleness();
    return {
      status: this.status,
      violations: this.snapshot ? flattenSnapshot(this.snapshot) : [],
      staleFiles,
    };
  }

  /**
   * Per-file findings (diagnostics) + R4 staleness for those files.
   * @param files - The files to serve diagnostics for.
   * @returns The per-file diagnostics with the stale-file report.
   */
  getDiagnostics(files: string[]): DaemonDiagnosticsResult {
    const staleFiles = this.checkStaleness(files);
    const diagnostics = [];
    if (this.snapshot) {
      for (const file of files) {
        const key = path.relative(this.projectRoot, file);
        for (const v of this.snapshot.visitorFindings[key] ?? []) {
          diagnostics.push(v);
        }
      }
    }
    return { status: this.status, diagnostics, staleFiles };
  }

  /**
   * R4 — validate that the served findings are current. Cheap-first: compare the
   * recorded mtime; only when it diverges (or the file is new/missing) is the
   * content re-hashed. `files` narrows the check to a specific read; `undefined`
   * checks the whole recorded set (count + newest mtime fast path, full hash on
   * divergence).
   * @param files - Optional file paths to check; undefined checks the whole set.
   * @returns The relative paths of files whose served findings are stale.
   */
  checkStaleness(files?: string[]): string[] {
    if (!this.snapshot) return [];
    const stale = new Set<string>();

    if (files && files.length > 0) {
      for (const file of files) {
        const abs = path.isAbsolute(file) ? file : path.join(this.projectRoot, file);
        const key = path.relative(this.projectRoot, abs);
        const rec = this.snapshot.files[key];
        try {
          const st = statSync(abs);
          if (rec && st.mtimeMs === rec.mtimeMs) continue; // mtime unchanged → current
          // mtime changed (or file is new): full hash to confirm.
          const hash = sha256(readFileSync(abs));
          if (!rec || hash !== rec.hash) stale.add(key);
        } catch {
          // Missing on disk: if we had recorded it, it's gone — stale; if never
          // recorded, it isn't ours to serve.
          if (rec) stale.add(key);
        }
      }
      return [...stale];
    }

    // Whole-set cheap pass (R4): stat each recorded file and compare its current
    // mtime to the snapshot's recorded mtime. Any divergence (or a missing file)
    // means the served set may be stale, so fall through to the full content-hash
    // diff. This is O(n) stat — no readFileSync — so the common "nothing changed"
    // read pays one stat per file, not one hash. A *content* change is always
    // reflected in the mtime of a normal write; the mtime-preserved case is the
    // job of the next-file `assertNoStaleFiles` gate, not this live read path.
    const recorded = this.snapshot.files;
    const rels = Object.keys(recorded);
    let diverged = false;
    for (const rel of rels) {
      try {
        const st = statSync(path.join(this.projectRoot, rel));
        if (st.mtimeMs !== recorded[rel].mtimeMs) {
          diverged = true;
          break;
        }
      } catch {
        stale.add(rel); // missing on disk
        diverged = true;
      }
    }
    if (diverged || stale.size > 0) {
      const current = hashAndStatFiles(rels.map((r) => path.join(this.projectRoot, r)), this.projectRoot);
      const diff = diffFiles(recorded, current);
      for (const rel of [...diff.changed, ...diff.deleted]) stale.add(rel);
    }
    return [...stale];
  }

  /**
   * Start: init parsers, claim the lease, seed, watch. Resolves once seed completes.
   * @returns A promise that resolves once the daemon is ready to serve.
   */
  async start(): Promise<void> {
    this.status = 'starting';
    await initParsers();

    // Same resolution as the runner (`resolveProjectConfig`): the project's
    // `.codeauditor.json` over the defaults, or the defaults alone, normalized
    // against the served project root (never this process's cwd), so the seed
    // discovers exactly the file set the audit analyzes.
    this.config = (await resolveProjectConfig(this.projectRoot)).config;

    const db = CodeIndexDB.getInstance(undefined, this.projectRoot);
    this.db = db;
    await db.initialize();

    const { leaseRunId, heartbeat } = claimLease(db, this.projectRoot);
    this.leaseRunId = leaseRunId;
    this.heartbeat = heartbeat;
    this.idleTimer = startIdleTimer(() => this.checkIdle());

    // A seed past its limit (a root far larger than the project: copies, corpora)
    // is abandoned as a stall, so hooks report it rather than a daemon spinning on.
    this.seedDeadline.start(() => void this.shutdown('seed timeout'), () => this.progress?.filesTotal ?? 0);
    try {
      await this.seed();
    } finally {
      this.seedDeadline.stop();
    }
    if (this.shutdownRequested) return;
    // A seed that finished proves the project audits again: drop any stall a
    // previous daemon's watchdog recorded, so hooks stop reporting it.
    rmSync(resolveDaemonStallPath(this.projectRoot), { force: true });

    this.status = 'ready';
    // A finished seed is worth an idle window of its own, or a long one is lost the moment it ends.
    this.markActivity();
    this.emitState();
    this.startWatcher();
  }

  // No client contact for the idle timeout: exit. A seed still running is left to
  // finish (or reach its SeedDeadline): abandoning it and seeding again on the next
  // request would loop on any project whose seed outlasts the gap between edits.
  private checkIdle(): void {
    if (this.shutdownRequested) return;
    if (this.activeConnections > 0) return;
    if (this.status !== 'ready') return;
    if (Date.now() - this.lastActivityAt < this.idleTimeoutMs) return;
    void this.shutdown('idle timeout');
  }

  private async seed(): Promise<void> {
    this.status = 'indexing';
    this.seedStartedAt = Date.now();

    const discovered = await discoverFilesDetailed(this.projectRoot, {
      includePaths: this.config?.includePaths,
      excludePaths: this.config?.excludePaths,
    });

    // Classify the corpus up front (the same `getAdapterForFile` the pipeline's
    // stage 1 uses) so the two-population ETA knows the source/orphan split
    // before the first sample.
    const registry = LanguageRegistry.getInstance();
    let sourceTotal = 0;
    for (const file of discovered.files) {
      if (registry.getAdapterForFile(file)) sourceTotal++;
    }
    const orphanTotal = discovered.files.length - sourceTotal;
    this.progress = {
      filesIndexed: 0,
      filesTotal: discovered.files.length,
      sourceTotal,
      orphanTotal,
    };
    // Reset the phase machine for this seed.
    this.phase = 'files';
    this.phaseCurrent = 0;
    this.phaseTotal = discovered.files.length;
    this.phaseStartedAt = Date.now();
    this.orphanStartedAt = 0;
    this.seenOrphan = false;
    this.emitState();

    const start = Date.now();
    const result = await createAuditRunner({
      projectRoot: this.projectRoot,
      configName: this.configName,
      progressCallback: (p) => this.onSeedProgress(p),
    }).run();
    const durationMs = Date.now() - start;

    // Reconcile deletions in the functions index. The full audit above refreshes
    // every file still in discovery, but a file that is deleted OR gitignored
    // since the last run is simply absent from discovery — its rows would
    // otherwise persist indefinitely as a stale "function that no longer exists".
    // `bulkCleanup` drops rows for any indexed path under projectRoot that is no
    // longer discoverable (not merely missing from disk — gitignored files still
    // exist but are no longer source).
    if (this.db) await this.db.bulkCleanup(this.projectRoot);

    // Finalize phase: split + hash + persist are the last work before `ready`.
    this.setPhase('finalize', 0, discovered.files.length);
    this.emitState();

    const split = splitFindings(result.analyzerResults, this.projectRoot);
    const files = hashAndStatFiles(discovered.files, this.projectRoot, (done) => {
      this.setPhase('finalize', done, discovered.files.length);
      this.emitState();
    });

    this.snapshot = {
      version: SNAPSHOT_VERSION,
      projectRoot: this.projectRoot,
      files,
      visitorFindings: split.visitorFindings,
      corpusFindings: split.corpusFindings,
      schemaFindings: split.schemaFindings,
    };
    this.persistCurrent(flattenSnapshot(this.snapshot), durationMs, result.metadata?.coverage);
  }

  /** Persist the current findings to the ledger (durable snapshot for the CLI). */
  private persistCurrent(violations: Violation[], durationMs: number, coverage?: RuleCoverage[]): void {
    if (!this.db) return;
    // Deliberately do NOT stamp content_hash / files_count / file_manifest_json
    // here. That per-run manifest is written for *audit jobs* (mcpAuditJobs),
    // where `computeStaleness` reads it back to answer "is this past run stale?".
    // The daemon serves staleness live over the socket (DaemonCore.checkStaleness)
    // from its in-memory snapshot, so a DB-level manifest on the daemon-audit /
    // lease rows has no reader — and on a large corpus it cost a full-corpus
    // re-hash plus ~200 KB of JSON per persist (39.5 MB across 204 runs on
    // recall). Drop it.
    const runInput = detectRunInput(
      'daemon-audit',
      'daemon',
      'all',
      this.projectRoot,
      PACKAGE_VERSION,
    );
    writeAuditToLedger(this.db.rawDb, runInput, violations, durationMs, 0, { coverage });
  }

  private startWatcher(): void {
    try {
      this.watcher = watch(this.projectRoot, { recursive: true }, (_eventType, filename) => {
        if (!filename) return; // unknown change — R4 read-time check is the backstop
        const abs = path.join(this.projectRoot, filename.toString());
        // Ignore infra/non-source noise before it counts as activity or queues a
        // reconcile. The daemon's own heartbeat writes the lease row into the
        // SQLite DB (a user-level OS cache, outside the project tree) every ~20s;
        // without this filter an in-tree `.cache`/`node_modules` change would (a)
        // reset the idle timer forever and (b) re-audit on every such write.
        // Only a change to a file the audit reads is a corpus change, and it is
        // no client contact: it queues a re-audit without keeping the daemon alive.
        if (!isSourcePath(abs, this.projectRoot, this.config)) return;
        this.pendingWatchPaths.add(abs);
        if (this.watchDebounce) clearTimeout(this.watchDebounce);
        this.watchDebounce = setTimeout(() => void this.reconcile(), WATCH_DEBOUNCE_MS);
        this.watchDebounce.unref?.();
      });
    } catch {
      // Linux < 20 (or other) may not support recursive watch; the R4 read-time
      // staleness check remains the correctness backstop. Log and continue.
      console.error('[code-auditor-daemon] recursive fs.watch unavailable; relying on read-time staleness');
    }
  }

  /** Warm re-audit of the files the watcher flagged. */
  private async reconcile(): Promise<void> {
    if (this.shutdownRequested || !this.snapshot) return;
    // A reconcile already running leaves these queued; it runs again for them when it ends.
    if (this.reindexing) return;
    const paths = [...this.pendingWatchPaths];
    this.pendingWatchPaths.clear();
    if (paths.length === 0) return;

    this.reindexing = true;
    const prevStatus = this.status;
    this.status = 'reindexing';
    this.emitState();

    try {
      // Classify each affected path as changed/added/deleted against the record.
      const changed: string[] = [];
      const added: string[] = [];
      const deleted: string[] = [];
      const freshFiles: Record<string, FileRecord> = {};
      for (const abs of paths) {
        // R5 — the watcher sees *everything* under the root, including any
        // SQLite DB + WAL/SHM files an in-tree `.cache`/`node_modules` write
        // produces. A bare "something changed" signal would re-audit (near the
        // full corpus) on every persist and loop. Only source paths are a corpus
        // change; drop infra + non-source noise before classification.
        if (!isSourcePath(abs, this.projectRoot, this.config)) continue;
        const key = path.relative(this.projectRoot, abs);
        const rec = this.snapshot.files[key];
        if (!existsSync(abs)) {
          if (rec) deleted.push(key);
          continue;
        }
        const rec2 = hashAndStatFiles([abs], this.projectRoot);
        const entry = rec2[key];
        if (!entry) continue;
        freshFiles[key] = entry;
        if (!rec) added.push(key);
        else if (rec.hash !== entry.hash) changed.push(key);
      }
      // Update the recorded file set for the affected files.
      for (const key of Object.keys(freshFiles)) this.snapshot.files[key] = freshFiles[key];
      for (const key of deleted) delete this.snapshot.files[key];

      if (changed.length === 0 && added.length === 0 && deleted.length === 0) {
        return;
      }

      // Reconcile deletions in the functions index. The scoped re-audit below
      // covers only `changed` + `added` files; a deleted file is absent from
      // that scope, so without this its rows would persist across runs.
      // `detectChangedFunctions` removes rows for paths that no longer exist.
      if (deleted.length > 0 && this.db) {
        await this.db.detectChangedFunctions(
          deleted.map((r) => path.join(this.projectRoot, r))
        );
      }

      // Schema-catalog hazard (mirrors next-file): a scoped run rebuilds the
      // known-tables catalog from only the changed files, so a table-definition
      // change can falsely flag unchanged query files `unknown-table`. A
      // `.sql`/`.prisma` file is the authoritative table-definition surface (DDL
      // + Prisma models); any change to one can shift the catalog, so escalate
      // BEFORE the scoped pass — running it first would throw its result away
      // (the next-file double-pipeline, defect #48).
      if (hasSchemaDefinitionChange(changed, added, deleted)) {
        await this.seed();
        emitFindings(this, this.snapshot);
        return;
      }

      const scopeFiles = [...changed, ...added].map((r) => path.join(this.projectRoot, r));
      const start = Date.now();
      const result = await createAuditRunner({
        projectRoot: this.projectRoot,
        configName: this.configName,
        scope: scopeFiles.length > 0 ? scopeFiles : undefined,
      }).run();
      const durationMs = Date.now() - start;

      const fresh = splitFindings(result.analyzerResults, this.projectRoot);

      // Code-file ORM table definitions (drizzle/`pgTable` in a `.ts` file) also
      // feed the catalog, and there is no cheap extension pre-check for those. A
      // scoped run's `tableCatalog` holds only the tables *changed* files define,
      // so a non-empty catalog here means a table definition may have shifted.
      const schemaCatalogTouched = (result.metadata?.tableCatalog?.length ?? 0) > 0;
      if (schemaCatalogTouched) {
        await this.seed();
        emitFindings(this, this.snapshot);
        return;
      }

      const merged = mergeFindings({
        cachedVisitor: this.snapshot.visitorFindings,
        freshVisitor: fresh.visitorFindings,
        cachedCorpus: this.snapshot.corpusFindings,
        freshCorpus: fresh.corpusFindings,
        // Schema findings are fact-based and rebuilt from a full corpus; a scoped
        // run only sees the changed files' facts, so its schema output is partial.
        // Preserve the cached set (mirrors `runNextFile`) — the escalation above
        // already re-seeded when a schema-definition file changed.
        freshSchema: this.snapshot.schemaFindings,
        changed,
        added,
        deleted,
      });
      this.snapshot.visitorFindings = merged.visitorFindings;
      this.snapshot.corpusFindings = merged.corpusFindings;
      this.snapshot.schemaFindings = merged.schemaFindings;

      this.persistCurrent(flattenSnapshot(this.snapshot), durationMs, result.metadata?.coverage);
      emitFindings(this, this.snapshot);
    } finally {
      this.reindexing = false;
      if (!this.shutdownRequested) this.status = prevStatus;
      this.emitState();
      // Files that changed while this ran were queued, not dropped: audit them now.
      if (this.pendingWatchPaths.size > 0) void this.reconcile();
    }
  }

  private emitState(): void {
    const state = this.getState();
    this.emit('state', state);
  }

  /**
   * Shut the daemon down: stop watching, close the lease, and emit `shutdown`.
   * @param reason - Why the daemon is shutting down (surfaced to listeners).
   * @returns A promise that resolves once the shutdown sequence has run.
   */
  async shutdown(reason = 'shutdown'): Promise<void> {
    if (this.shutdownRequested) return;
    this.shutdownRequested = true;
    this.status = 'shutting-down';
    this.emitState();

    if (this.watchDebounce) clearTimeout(this.watchDebounce);
    if (this.watcher) this.watcher.close();
    if (this.heartbeat) clearInterval(this.heartbeat);
    if (this.idleTimer) clearInterval(this.idleTimer);

    if (this.db && this.leaseRunId) {
      try {
        patchLedgerRun(this.db.rawDb, this.leaseRunId, {
          status: 'completed',
          finishedAt: new Date().toISOString(),
        });
      } catch {
        // best-effort
      }
    }
    this.emit('shutdown', reason);
  }
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function flattenSnapshot(s: NextFileSnapshot): Violation[] {
  return [
    ...Object.values(s.visitorFindings).flat(),
    ...s.corpusFindings,
    ...s.schemaFindings,
  ];
}

// ---------------------------------------------------------------------------
// Seed ETA + lease/idle helpers. Extracted from `DaemonCore` so the class stays
// under the class-size method ceiling; they are pure functions over the state
// they are given rather than `this`.
// ---------------------------------------------------------------------------

function clampRetry(ms: number): number {
  return Math.min(RETRY_AFTER_MAX_MS, Math.max(RETRY_AFTER_MIN_MS, Math.round(ms)));
}

/**
 * Files phase — the two-population split. Source files (parsed, ~11ms each)
 * are priced at the source rate; orphan files (raw, mostly no visitor) at the
 * orphan rate. Discovery classifies both up front, so the split is known
 * before the first sample. During the source phase the orphan rate is not yet
 * observed, so orphans are priced at the source rate (the honest fallback —
 * conservative, never an underestimate); once the source phase completes, the
 * orphan tail is priced on its own (much faster) rate.
 */
function deriveFilesEta(
  now: number,
  seedStartedAt: number,
  progress: SeedProgress,
  orphanStartedAt: number,
): number | null {
  const elapsedSec = (now - seedStartedAt) / 1000;
  const { filesIndexed, filesTotal, sourceTotal } = progress;
  if (filesIndexed <= 0 || elapsedSec <= 0) return null; // throughput unknown yet

  // Degenerate case: no source files — the whole corpus is orphan, priced at
  // the cumulative rate (there is no source phase to complete first).
  if (sourceTotal <= 0) {
    const rate = filesIndexed / elapsedSec;
    if (rate <= 0) return null;
    return clampRetry(((filesTotal - filesIndexed) / rate) * 1000);
  }

  const sourceIndexed = Math.min(filesIndexed, sourceTotal);
  const orphanIndexed = Math.max(0, filesIndexed - sourceTotal);

  if (sourceIndexed < sourceTotal) {
    // Source phase: orphans priced at the source rate (fallback). This equals
    // the cumulative estimate — pessimistic early, honest about what it knows.
    const sourceRate = sourceIndexed / elapsedSec;
    if (sourceRate <= 0) return null;
    const remaining = filesTotal - sourceIndexed; // source remaining + all orphans
    return clampRetry((remaining / sourceRate) * 1000);
  }

  // Orphan phase: source is done; price the orphan tail on its own rate.
  // (`orphanStartedAt` is set the first time `filesIndexed >= sourceTotal`; a
  // still-unset boundary can only mean `orphanIndexed` is 0, which is handled
  // by the `sourceIndexed < sourceTotal` branch above.)
  const orphanElapsedSec = (now - orphanStartedAt) / 1000;
  if (orphanElapsedSec <= 0) return RETRY_AFTER_MAX_MS;
  const orphanRate = orphanIndexed / orphanElapsedSec;
  if (orphanRate <= 0) return RETRY_AFTER_MAX_MS;
  const orphanRemaining = progress.orphanTotal - orphanIndexed;
  if (orphanRemaining <= 0) return RETRY_AFTER_MIN_MS;
  return clampRetry((orphanRemaining / orphanRate) * 1000);
}

/** Reducer/derived/finalize phases — uniform unit, priced on the phase's own window. */
function derivePhaseEta(
  now: number,
  phase: SeedPhase,
  phaseCurrent: number,
  phaseTotal: number,
  phaseStartedAt: number,
): number | null {
  if (phaseTotal <= 0) return RETRY_AFTER_MAX_MS; // no work priced in this phase — conservative
  if (phaseCurrent <= 0) return RETRY_AFTER_MAX_MS; // rate unknown yet, work known to remain
  const phaseElapsedSec = (now - phaseStartedAt) / 1000;
  if (phaseElapsedSec <= 0) return RETRY_AFTER_MAX_MS;
  const rate = phaseCurrent / phaseElapsedSec;
  if (rate <= 0) return RETRY_AFTER_MAX_MS;
  const remaining = phaseTotal - phaseCurrent;
  const rawMs = remaining <= 0 ? 0 : (remaining / rate) * 1000;
  const eta = clampRetry(rawMs);
  // The 250ms floor means "almost ready". That is only ever true in the final
  // phase: in reducers/derived a later phase has not started, so a floor-level
  // estimate would understate time-to-ready and must stay conservative.
  if (phase !== 'finalize' && eta === RETRY_AFTER_MIN_MS) return RETRY_AFTER_MAX_MS;
  return eta;
}

/**
 * The first audit's time limit. Past it the overrun is recorded as a stall (a hook
 * reports it, naming the root and how to narrow it, and starts no daemon into it)
 * and the daemon is told to stop. Checked by a timer and on every progress tick:
 * a seed whose work never yields to the event loop between ticks starves a timer.
 */
class SeedDeadline {
  private timer: NodeJS.Timeout | null = null;
  private startedAt = 0;
  private onExpire: (() => void) | null = null;

  constructor(private readonly projectRoot: string, private readonly limitMs: number | undefined, private readonly logPath: string | null) {}

  /**
   * Start the clock.
   * @param onExpire - Stops the daemon; called once, when the limit passes.
   * @param filesTotal - The files the seed is auditing, for the record.
   */
  start(onExpire: () => void, filesTotal: () => number): void {
    if (!this.limitMs) return;
    this.startedAt = Date.now();
    this.onExpire = onExpire;
    this.timer = setTimeout(() => this.expire(filesTotal()), this.limitMs);
  }

  /**
   * Expire now if the limit has passed (a progress tick).
   * @param filesTotal - The files the seed is auditing.
   */
  check(filesTotal: number): void {
    if (this.onExpire && Date.now() - this.startedAt > (this.limitMs ?? Infinity)) this.expire(filesTotal);
  }

  /** The seed finished, or the daemon is stopping: the clock no longer runs. */
  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.onExpire = null;
  }

  private expire(filesTotal: number): void {
    const onExpire = this.onExpire;
    if (!onExpire) return;
    this.stop();
    const marker = resolveDaemonStallPath(this.projectRoot);
    try {
      mkdirSync(path.dirname(marker), { recursive: true });
      writeFileSync(marker, `${JSON.stringify({
        at: Date.now(), stallMs: this.limitMs, pid: process.pid, logPath: this.logPath,
        reason: 'seed', filesTotal, projectRoot: this.projectRoot,
      })}\n`);
    } catch (err) {
      console.error(`[code-auditor-daemon] could not record the seed stall at ${marker}: ${(err as Error).message}`);
    }
    console.error(`[code-auditor-daemon] FATAL: the first audit of ${this.projectRoot} did not finish within ${this.limitMs} ms; stopping.`);
    onExpire();
  }
}

/**
 * True if a watcher-flagged path belongs to the audited corpus (R5). The
 * watcher reports every change under the root — including any SQLite DB, WAL,
 * and SHM files an in-tree `.cache`/`node_modules` write produces — so the
 * reconcile gate must filter to source extensions and never infra dirs, or a
 * single persist would re-audit the corpus and loop.
 *
 * @param abs The absolute path the watcher reported.
 * @param projectRoot The audited project's root.
 * @param config The project config's include and exclude globs, when there is one.
 * @returns True when discovery of the root would yield the path: inside it, not
 *   under a default-excluded directory (`dist/`, `node_modules/`) or a gitignored
 *   one, inside the include globs and outside the exclude globs, with an extension
 *   the audit reads (a dotenv name counts as `.env`).
 */
export function isSourcePath(abs: string, projectRoot: string, config?: Pick<AuditConfig, 'includePaths' | 'excludePaths'> | null): boolean {
  // The audit's own discovery rules (default exclusions such as `dist/`, the
  // nearest repo's .gitignore, the config's include/exclude globs): a build
  // writing output or an edit in an excluded tree is not a change to the audit.
  return isDiscoverable(abs, projectRoot, { includePaths: config?.includePaths, excludePaths: config?.excludePaths });
}

/** Claim the daemon lease row and start the heartbeat (R5). Returns the lease id + timer. */
function claimLease(db: CodeIndexDB, projectRoot: string): { leaseRunId: string; heartbeat: NodeJS.Timeout } {
  // Reclaim any stale daemon lease from a prior crashed instance (R5).
  try {
    reclaimStaleRunning(db.rawDb, projectRoot, DAEMON_LEASE_TTL_MS);
  } catch {
    // best-effort — the socket bind is the primary exclusivity guard.
  }

  const runInput = detectRunInput('daemon', 'daemon', 'all', projectRoot, PACKAGE_VERSION);
  const leaseRunId = createLedgerRun(db.rawDb, runInput, { status: 'running', projectRoot });
  const now = new Date().toISOString();
  patchLedgerRun(db.rawDb, leaseRunId, {
    startedAt: now,
    heartbeatAt: now,
    runnerPid: process.pid,
    runnerPidStartedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    runnerHost: hostname(),
  });

  const heartbeatMs = Math.max(5000, Math.floor(DAEMON_LEASE_TTL_MS / 3));
  const heartbeat = setInterval(() => {
    try {
      patchLedgerRun(db.rawDb, leaseRunId, { heartbeatAt: new Date().toISOString() });
    } catch {
      // best-effort heartbeat
    }
  }, heartbeatMs);
  heartbeat.unref?.();
  return { leaseRunId, heartbeat };
}

/** Arm the idle timer that shuts the daemon down after `idleTimeoutMs` of inactivity. */
function startIdleTimer(checkIdle: () => void): NodeJS.Timeout {
  const timer = setInterval(checkIdle, 1000);
  timer.unref?.();
  return timer;
}

function emitFindings(core: DaemonCore, snapshot: NextFileSnapshot | null): void {
  if (snapshot) core.emit('findings', snapshot);
}
