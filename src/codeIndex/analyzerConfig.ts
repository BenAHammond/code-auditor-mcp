/**
 * Analyzer-config storage. A project's configs live in its own index (the
 * `analyzer_configs` table, keyed by the project's absolute path); configs
 * stored with no project live in one user-level file every audit reads
 * (src/config/globalAnalyzerConfigs.ts), so they reach every project. Each
 * changed threshold's rationale (Spec 36 R5) is stored with its config.
 */

import path from 'node:path';
import type { SqliteDatabase } from '../sqlite/types.js';
import { readGlobalAnalyzerSettings, writeGlobalAnalyzerSettings } from '../config/globalAnalyzerConfigs.js';
import { tryParseJson } from './shared.js';
import { discoverProjectRoot } from '../dataPaths.js';

/** Where a config is stored: one project (by any spelling of its path), or every project. */
interface ConfigScope {
  projectPath?: string;
  isGlobal?: boolean;
}

/**
 * The project a scope names, as the root the project's index is keyed by
 * (discoverProjectRoot: its git root or package.json directory), so a config
 * stored for any path inside a project is the one an audit of any other path
 * inside it reads. Undefined for a global scope.
 */
function projectOf(scope: ConfigScope | undefined): string | undefined {
  const global = scope?.isGlobal ?? !scope?.projectPath;
  return global || !scope?.projectPath ? undefined : discoverProjectRoot(path.resolve(scope.projectPath));
}

/**
 * Store, read and delete analyzer configs by analyzer name, for one project or
 * for every project.
 */
export class AnalyzerConfigIndex {
  /**
   * Wrap the shared SQLite handle that holds project configs.
   * @param db the SQLite database handle.
   */
  constructor(private db: SqliteDatabase) {
    this.rekeyLegacyProjects();
  }

  /**
   * Re-key project configs stored under a path other than the project's root (an index written
   * before configs were keyed by root kept the path as given: a symlinked spelling, a
   * subdirectory), so audits and resets of that project find them. Where the root already has a
   * config for the analyzer (stored there, or a later-stored one under another spelling of the
   * same root), that one stands and the older row is dropped: decided per analyzer.
   */
  private rekeyLegacyProjects(): void {
    // Newest first: `rank` breaks a tie between two spellings' configs stored at the same instant.
    const stored = this.db.prepare(
      'SELECT project_path, MAX(updated_at) AS latest FROM analyzer_configs WHERE is_global = 0 GROUP BY project_path ORDER BY latest DESC',
    ).all() as Array<{ project_path: string }>;
    const moves = stored
      .map(({ project_path: stale }) => ({ stale, root: discoverProjectRoot(path.resolve(stale)) }))
      .filter(({ stale, root }) => root !== stale);
    if (moves.length === 0) return;
    // One statement per step over every move at once (a VALUES table): first drop each old row the
    // root, or a later-stored row for the same analyzer under another spelling, already covers, then
    // re-key the rest. Done row-free in SQL, not per path, so a large legacy index is one pass.
    const values = moves.map(() => '(?, ?, ?)').join(', ');
    const params = moves.flatMap(({ stale, root }, rank) => [stale, root, rank]);
    const withMoves = `WITH moves(stale, root, rank) AS (VALUES ${values})`;
    this.db.prepare(`${withMoves}
      DELETE FROM analyzer_configs AS old WHERE old.is_global = 0 AND EXISTS (
        SELECT 1 FROM moves m WHERE m.stale = old.project_path AND EXISTS (
          SELECT 1 FROM analyzer_configs keep WHERE keep.is_global = 0 AND keep.analyzer_name = old.analyzer_name
            AND (keep.project_path = m.root
              OR EXISTS (SELECT 1 FROM moves n WHERE n.stale = keep.project_path AND n.root = m.root AND n.stale <> m.stale
                AND (keep.updated_at > old.updated_at OR (keep.updated_at = old.updated_at AND n.rank < m.rank))))))`).run(...params);
    this.db.prepare(`${withMoves}
      UPDATE analyzer_configs SET project_path = (SELECT root FROM moves WHERE stale = project_path)
      WHERE is_global = 0 AND project_path IN (SELECT stale FROM moves)`).run(...params);
  }

  /**
   * Upsert an analyzer configuration.
   * @param analyzerName the analyzer the configuration belongs to.
   * @param config the configuration object to store.
   * @param options `projectPath` ties it to that project (any spelling of the path); with none, or `isGlobal`, it applies to every project. `rationales` maps each threshold key the config changes (`solid.maxMethodsPerClass`) to why. `metadata` carries extra JSON for a project config.
   * @returns the analyzer name the configuration was stored under.
   */
  async storeAnalyzerConfig(
    analyzerName: string,
    config: Record<string, unknown>,
    options?: ConfigScope & { rationales?: Record<string, string>; metadata?: Record<string, unknown> }
  ): Promise<string> {
    const project = projectOf(options);
    const rationales = options?.rationales ?? {};
    if (!project) {
      const settings = readGlobalAnalyzerSettings();
      writeGlobalAnalyzerSettings({
        configs: { ...settings.configs, [analyzerName]: config },
        rationales: { ...withoutAnalyzer(settings.rationales, analyzerName), ...rationales },
      });
      return analyzerName;
    }
    const now = new Date().toISOString();
    const metadata = JSON.stringify({ ...(options?.metadata ?? {}), rationales });
    const existing = this.db.prepare(
      'SELECT id FROM analyzer_configs WHERE analyzer_name = ? AND project_path = ? AND is_global = 0'
    ).get(analyzerName, project) as { id: number } | undefined;
    if (existing) {
      this.db.prepare('UPDATE analyzer_configs SET config_json = ?, updated_at = ?, metadata_json = ? WHERE id = ?')
        .run(JSON.stringify(config), now, metadata, existing.id);
    } else {
      this.db.prepare(
        `INSERT INTO analyzer_configs (analyzer_name, project_path, is_global, config_json, created_by, created_at, updated_at, metadata_json)
         VALUES (?, ?, 0, ?, 'user', ?, ?, ?)`
      ).run(analyzerName, project, JSON.stringify(config), now, now, metadata);
    }
    return analyzerName;
  }

  /**
   * An analyzer's config: the project's own when it has one, else the global one.
   * @param analyzerName the analyzer whose configuration to read.
   * @param projectPath the project to look in first, by any spelling of its path.
   * @returns the configuration, or null when neither scope has one.
   */
  async getAnalyzerConfig(analyzerName: string, projectPath?: string): Promise<Record<string, unknown> | null> {
    const project = projectOf({ projectPath });
    if (project) {
      const row = this.db.prepare(
        'SELECT config_json FROM analyzer_configs WHERE analyzer_name = ? AND project_path = ? AND is_global = 0'
      ).get(analyzerName, project) as { config_json: string } | undefined;
      if (row) return tryParseJson(row.config_json);
    }
    return this.globalConfigs()[analyzerName] ?? null;
  }

  /**
   * Every analyzer config that applies: the global ones, with the project's own on top.
   * @param projectPath the project whose configs overlay the global set, by any spelling of its path.
   * @returns a map of analyzer name to configuration.
   */
  async getAllAnalyzerConfigs(projectPath?: string): Promise<Record<string, Record<string, unknown>>> {
    const configs: Record<string, Record<string, unknown>> = { ...this.globalConfigs() };
    const project = projectOf({ projectPath });
    if (project) {
      const locals = this.db.prepare(
        'SELECT analyzer_name, config_json FROM analyzer_configs WHERE project_path = ? AND is_global = 0'
      ).all(project) as Array<{ analyzer_name: string; config_json: string }>;
      for (const c of locals) configs[c.analyzer_name] = tryParseJson(c.config_json);
    }
    return configs;
  }

  /**
   * The rationale for every changed threshold that applies: the global ones,
   * with the project's own on top.
   * @param projectPath the project whose rationales overlay the global set, by any spelling of its path.
   * @returns threshold key (`solid.maxMethodsPerClass`) → why it was changed.
   */
  async getAllRationales(projectPath?: string): Promise<Record<string, string>> {
    const rationales = { ...readGlobalAnalyzerSettings().rationales };
    const project = projectOf({ projectPath });
    if (project) {
      const rows = this.db.prepare('SELECT metadata_json FROM analyzer_configs WHERE project_path = ? AND is_global = 0')
        .all(project) as Array<{ metadata_json: string | null }>;
      for (const row of rows) Object.assign(rationales, (tryParseJson(row.metadata_json ?? '{}') as { rationales?: Record<string, string> } | null)?.rationales ?? {});
    }
    return rationales;
  }

  /**
   * Delete one analyzer's config in a scope.
   * @param analyzerName the analyzer whose configuration to delete.
   * @param options the scope: a project, or global.
   * @returns true when a config was removed, false when there was none.
   */
  async deleteAnalyzerConfig(analyzerName: string, options?: ConfigScope): Promise<boolean> {
    const project = projectOf(options);
    if (project) {
      return this.db.prepare('DELETE FROM analyzer_configs WHERE analyzer_name = ? AND project_path = ? AND is_global = 0')
        .run(analyzerName, project).changes > 0;
    }
    const legacy = this.db.prepare('DELETE FROM analyzer_configs WHERE analyzer_name = ? AND is_global = 1').run(analyzerName).changes > 0;
    const { configs, rationales } = readGlobalAnalyzerSettings();
    if (!(analyzerName in configs)) return legacy;
    delete configs[analyzerName];
    writeGlobalAnalyzerSettings({ configs, rationales: withoutAnalyzer(rationales, analyzerName) });
    return true;
  }

  /**
   * Delete every config of a project, or every global config.
   * @param projectPath the project whose configs to delete; with none, the global configs.
   * @returns a promise that resolves once the configs are deleted.
   */
  async resetAnalyzerConfigs(projectPath?: string): Promise<void> {
    const project = projectOf({ projectPath });
    if (project) {
      this.db.prepare('DELETE FROM analyzer_configs WHERE project_path = ? AND is_global = 0').run(project);
      return;
    }
    this.db.prepare('DELETE FROM analyzer_configs WHERE is_global = 1').run();
    writeGlobalAnalyzerSettings({ configs: {}, rationales: {} });
  }

  /** The global configs: the user-level file over any this index stored as global before it existed. */
  private globalConfigs(): Record<string, Record<string, unknown>> {
    const legacy = this.db.prepare('SELECT analyzer_name, config_json FROM analyzer_configs WHERE is_global = 1')
      .all() as Array<{ analyzer_name: string; config_json: string }>;
    return { ...Object.fromEntries(legacy.map((c) => [c.analyzer_name, tryParseJson(c.config_json)])), ...readGlobalAnalyzerSettings().configs };
  }
}

/** `rationales` without the keys of one analyzer (`<analyzer>.<key>`). */
function withoutAnalyzer(rationales: Record<string, string>, analyzerName: string): Record<string, string> {
  return Object.fromEntries(Object.entries(rationales).filter(([key]) => !key.startsWith(`${analyzerName}.`)));
}
