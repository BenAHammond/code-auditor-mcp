/**
 * Project configs an older index stored under the path as given (a symlinked
 * spelling such as macOS `/var` for `/private/var`, or a subdirectory) are
 * re-keyed to the project root when the index opens, so audits and resets of
 * the project find them instead of silently ignoring them.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqlite } from '../../sqlite/driver.js';
import { AnalyzerConfigIndex } from '../../codeIndex/analyzerConfig.js';
import type { SqliteDatabase } from '../../sqlite/types.js';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A project directory with a package.json and a `src` subdirectory, as spelled by tmpdir(). */
function project(): { given: string; root: string } {
  const given = mkdtempSync(join(tmpdir(), 'ca-rekey-'));
  dirs.push(given);
  writeFileSync(join(given, 'package.json'), '{"name":"p"}');
  mkdirSync(join(given, 'src'));
  return { given, root: realpathSync(given) };
}

/** An index holding the given rows, as an older version stored them. */
function indexWith(rows: Array<{ analyzer: string; path: string; config: object; at: string }>): SqliteDatabase {
  const db = openSqlite(':memory:', { timeoutMs: 30_000 });
  db.exec(`CREATE TABLE analyzer_configs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, analyzer_name TEXT NOT NULL, project_path TEXT, is_global INTEGER DEFAULT 0,
    config_json TEXT NOT NULL DEFAULT '{}', version TEXT, created_by TEXT DEFAULT 'system',
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')), metadata_json TEXT)`);
  db.prepare(`INSERT INTO analyzer_configs (analyzer_name, project_path, is_global, config_json, updated_at) VALUES ${rows.map(() => '(?, ?, 0, ?, ?)').join(', ')}`)
    .run(...rows.flatMap((r) => [r.analyzer, r.path, JSON.stringify(r.config), r.at]));
  return db;
}

describe('a project config stored under a path other than the root', () => {
  it('is read for the project after the index opens: subdirectory spelling', async () => {
    const { given, root } = project();
    const store = new AnalyzerConfigIndex(indexWith([{ analyzer: 'documentation', path: join(root, 'src'), config: { requireFunctionDocs: false }, at: '2026-01-01' }]));
    expect(await store.getAnalyzerConfig('documentation', given)).toEqual({ requireFunctionDocs: false });
  });

  it('is read for the project after the index opens: as-given spelling of the root', async () => {
    const { given, root } = project();
    const spelled = given === root ? `${root}/` : given;
    const store = new AnalyzerConfigIndex(indexWith([{ analyzer: 'documentation', path: spelled, config: { requireFunctionDocs: false }, at: '2026-01-01' }]));
    expect(await store.getAnalyzerConfig('documentation', root)).toEqual({ requireFunctionDocs: false });
  });

  it('gives way to a config the root already has, and of two old spellings the later stands', async () => {
    const { root } = project();
    const db = indexWith([
      { analyzer: 'documentation', path: root, config: { requireFunctionDocs: true }, at: '2026-03-01' },
      { analyzer: 'documentation', path: join(root, 'src'), config: { requireFunctionDocs: false }, at: '2026-02-01' },
      { analyzer: 'solid', path: join(root, 'src'), config: { maxMethods: 9 }, at: '2026-01-01' },
      { analyzer: 'solid', path: `${root}/src/`, config: { maxMethods: 12 }, at: '2026-02-01' },
    ]);
    const store = new AnalyzerConfigIndex(db);
    // One row per analyzer is left, all under the root: the superseded ones are gone, not shadowed.
    expect(db.prepare('SELECT analyzer_name, project_path FROM analyzer_configs ORDER BY analyzer_name').all())
      .toEqual([{ analyzer_name: 'documentation', project_path: root }, { analyzer_name: 'solid', project_path: root }]);
    expect(await store.getAnalyzerConfig('documentation', root)).toEqual({ requireFunctionDocs: true });
    expect(await store.getAnalyzerConfig('solid', root)).toEqual({ maxMethods: 12 });
  });

  // Per analyzer: `src` stored the newest row overall (solid, Dec), but `src/` holds the newer dry.
  it('keeps the newest config of each analyzer, whichever spelling stored the newest row overall', async () => {
    const { root } = project();
    const db = indexWith([
      { analyzer: 'solid', path: join(root, 'src'), config: { maxMethods: 9 }, at: '2026-12-01' },
      { analyzer: 'dry', path: join(root, 'src'), config: { minLines: 5 }, at: '2026-01-01' },
      { analyzer: 'dry', path: `${root}/src/`, config: { minLines: 8 }, at: '2026-06-01' },
    ]);
    const store = new AnalyzerConfigIndex(db);
    expect(await store.getAnalyzerConfig('dry', root)).toEqual({ minLines: 8 });
    expect(await store.getAnalyzerConfig('solid', root)).toEqual({ maxMethods: 9 });
  });

  it('is removed by a reset of the project', async () => {
    const { root } = project();
    const store = new AnalyzerConfigIndex(indexWith([{ analyzer: 'documentation', path: join(root, 'src'), config: { requireFunctionDocs: false }, at: '2026-01-01' }]));
    await store.resetAnalyzerConfigs(root);
    expect(await store.getAnalyzerConfig('documentation', root)).toBeNull();
  });
});
