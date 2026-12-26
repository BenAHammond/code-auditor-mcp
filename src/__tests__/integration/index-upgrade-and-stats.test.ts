/**
 * The code index's upgrade and its summary queries, against a real (in-memory)
 * index:
 * - a 4.1.1 index upgrades in place to the current schema: user rows survive
 *   and the dead `style_class_usage` table (written, never read) is gone;
 * - graph stats count edges and distinct nodes per graph type in one query;
 * - churn extraction skips work when HEAD and the window are unchanged, and
 *   returns the stored counts;
 * - the code map's style total is the sum of its per-mechanism counts.
 *
 * Integration suite — hermetic: SQLite in memory, git faked.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { copyFile, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from '../helpers/tempDir.js';
import { fakeGit, gitCalls, resetGit } from '../../../test/hermetic/git.js';
import { CodeIndexDB } from '../../codeIndexDB.js';
import { extractChurn } from '../../churn/churnExtractor.js';
import { CodeMapGenerator } from '../../services/CodeMapGenerator.js';

const FIXTURE_411 = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'upgrade', '4.1.1-sqlite-index.db');

afterEach(() => {
  CodeIndexDB.resetInstance();
  resetGit();
});

/** Whether the index has a table of this name. */
const hasTable = (db: CodeIndexDB, name: string): boolean =>
  db.rawDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

describe('the code index', () => {
  it('upgrades a 4.1.1 index in place, keeping user rows and dropping the dead class-usage table', async () => {
    const dbPath = join(tempDir('ca-upgrade-'), 'index.db');
    await copyFile(FIXTURE_411, dbPath);
    const db = new CodeIndexDB(dbPath);
    await db.initialize();

    const version = db.rawDb.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string };
    expect(Number(version.value)).toBe(21);
    expect(hasTable(db, 'style_class_usage')).toBe(false);
    expect(hasTable(db, 'style_declarations')).toBe(true);
    const tasks = await db.projectTasks.listProjectTasks('/test/proj');
    expect(tasks.map((t) => t.title)).toEqual(['Fix login bug']);
    await db.close();
  });

  it('a fresh index has no class-usage table', async () => {
    const db = CodeIndexDB.getInstance(':memory:');
    await db.initialize();
    expect(hasTable(db, 'style_class_usage')).toBe(false);
  });

  it('counts graph edges and distinct nodes per graph type', async () => {
    const db = CodeIndexDB.getInstance(':memory:');
    await db.initialize();
    const edge = db.rawDb.prepare('INSERT INTO graph_cache (graph_type, node_key, neighbor_key, weight) VALUES (?, ?, ?, 1)');
    for (const [type, from, to] of [['call', 'a', 'b'], ['call', 'a', 'c'], ['call', 'b', 'c'], ['import', 'x.ts', 'y.ts']]) edge.run(type, from, to);

    expect(db.graph.getGraphStats()).toMatchObject({ callEdges: 3, callNodes: 2, importEdges: 1, importNodes: 1, unresolvedCalls: 0 });
  });

  it('skips churn extraction when HEAD and the window are unchanged, returning the stored counts', async () => {
    const dir = tempDir('ca-churn-');
    await writeFile(join(dir, 'seed.ts'), 'export const x = 1;\n');
    const head = '0123456789abcdef0123456789abcdef01234567';
    fakeGit(({ args }) => {
      if (args[0] === 'rev-parse') return args[1] === 'HEAD' ? `${head}\n` : '.git\n';
      if (args[0] === 'log' && args.includes('--numstat')) return `${head}|t|1700000000\n\n1\t0\tseed.ts\n`;
      if (args[0] === 'log') return '';
      return undefined;
    });
    const db = CodeIndexDB.getInstance(':memory:');
    await db.initialize();

    const first = extractChurn(db.rawDb, dir, { churnWindowMonths: 6 });
    expect(first.fileCount).toBe(1);
    const logsBefore = gitCalls().filter((c) => c.args[0] === 'log').length;

    const second = extractChurn(db.rawDb, dir, { churnWindowMonths: 6 });
    expect(second).toMatchObject({ fileCount: first.fileCount, functionCount: first.functionCount });
    expect(gitCalls().filter((c) => c.args[0] === 'log').length).toBe(logsBefore);
  });

  it("totals the code map's style declarations as the sum of its mechanisms", async () => {
    const db = CodeIndexDB.getInstance(':memory:');
    await db.initialize();
    const decl = db.rawDb.prepare(
      'INSERT INTO style_declarations (property, raw_value, normalized_value, mechanism, file_path, line) VALUES (?, ?, ?, ?, ?, 1)',
    );
    for (const [property, value, mechanism] of [['color', 'red', 'css'], ['margin', '4px', 'css'], ['padding', '8px', 'tailwind']]) {
      decl.run(property, value, value, mechanism, '/p/a.css');
    }

    const generator = new CodeMapGenerator();
    const map = await generator.generatePaginatedCodeMap('/p');
    const styles = await db.codeMap.getCodeMapSection(map.mapId, 'styles');
    expect(styles?.metadata).toMatchObject({ totalDeclarations: 3, mechanismCount: 2 });
  });
});
