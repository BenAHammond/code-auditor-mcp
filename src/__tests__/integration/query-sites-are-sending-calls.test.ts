/**
 * A TypeScript query site is a call that sends a statement: a method on a
 * database handle, or a call of an in-repo wrapper that runs its SQL. A SQL
 * string handed to any other function is text, so too-many-queries does not
 * count it as a round trip (Go already counted only database calls).
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const HEAD = "import Database from 'better-sqlite3';\n\nconst db = new Database(':memory:');\n\n/** Reads one row. */\nexport function one(): unknown {\n  return db.prepare('SELECT 1 FROM t').get();\n}\n\n";

/** The too-many-queries findings for one file `repo.ts` holding `text`. */
async function tooManyQueries(text: string): Promise<{ line?: number; message: string }[]> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-query-sites-'));
  try {
    await writeFile(join(dir, 'repo.ts'), text);
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    return Object.values(result.analyzerResults ?? {})
      .flatMap((a) => a.violations ?? [])
      .filter((v) => v.rule === 'too-many-queries' && v.file.endsWith('repo.ts'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const STATEMENTS = [
  'INSERT INTO t (id) VALUES (?)',
  'UPDATE t SET n = n + 1 WHERE id = ?',
  'DELETE FROM t WHERE id = ?',
  'INSERT INTO u (id) VALUES (?)',
  'UPDATE u SET n = n + 1 WHERE id = ?',
  'DELETE FROM u WHERE id = ?',
];

describe('a TypeScript query site is a call that sends a statement', () => {
  it('SQL strings handed to a plain helper are not queries', async () => {
    const helper = '/** Labels a statement. */\nfunction label(verb: string, sql: string): string {\n  return `${verb}: ${sql}`;\n}\n\n';
    const calls = STATEMENTS.map((s, i) => `    label('step${i}', '${s}'),`).join('\n');
    const found = await tooManyQueries(`${HEAD}${helper}/** Builds labels. */\nexport function labels(): string[] {\n  return [\n${calls}\n  ];\n}\n`);
    expect(found).toEqual([]);
  });

  it('SQL strings passed to no call are not queries', async () => {
    const held = STATEMENTS.map((s, i) => `  const s${i} = '${s}';`).join('\n');
    const found = await tooManyQueries(`${HEAD}/** Holds statements. */\nexport function held(): number {\n${held}\n  return [s0, s1, s2, s3, s4, s5].length;\n}\n`);
    expect(found).toEqual([]);
  });

  it('six real round trips are still reported, naming the six lines', async () => {
    const runs = STATEMENTS.map((s) => `  db.prepare('${s}').run(id);`).join('\n');
    const text = `${HEAD}/** Writes everything. */\nexport function writeAll(id: number): void {\n${runs}\n}\n`;
    const found = await tooManyQueries(text);
    const firstRun = text.split('\n').findIndex((l) => l.includes('.run(id)')) + 1;
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('has 6 queries');
    expect(found[0].message).toContain(`lines ${firstRun}, ${firstRun + 1}, ${firstRun + 2}, ${firstRun + 3}, ${firstRun + 4} and ${firstRun + 5}`);
  });

  it('SQL built in a constant then run counts once per run', async () => {
    const runs = Array.from({ length: 6 }, () => '  db.prepare(SQL).run();').join('\n');
    const found = await tooManyQueries(`${HEAD}const SQL = 'UPDATE t SET n = n + 1';\n\n/** Bumps six times. */\nexport function bump(): void {\n${runs}\n}\n`);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('has 6 queries');
  });

  it('query-builder chains on a handle reached through a parameter still count', async () => {
    const chains = Array.from({ length: 6 }, (_, i) => `  await db.select().from(t${i}).where(eq(t${i}.id, id)).all();`).join('\n');
    const head = "import { drizzle } from 'drizzle-orm/libsql';\nimport { eq } from 'drizzle-orm';\nimport { t0, t1, t2, t3, t4, t5 } from './schema';\n\nconst defaultDb = drizzle({ url: ':memory:' });\n\n";
    const found = await tooManyQueries(`${head}/** Loads a page. */\nexport async function load(id: number, ctx?: { db?: typeof defaultDb }): Promise<void> {\n  const db = ctx?.db ?? defaultDb;\n${chains}\n}\n`);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('has 6 queries');
  });

  it('SQL handed to a local arrow wrapper over an unproven handle still counts', async () => {
    const calls = STATEMENTS.map((s) => `  await rows('${s}');`).join('\n');
    const found = await tooManyQueries(`${HEAD}/** Runs everything against a handle it is given. */\nexport async function main(remote: { prepare(sql: string): { all(): Promise<unknown> } }): Promise<void> {\n  const rows = (sql: string) => remote.prepare(sql).all();\n${calls}\n}\n`);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('has 6 queries');
  });

  it('SQL handed to a local wrapper that sends it through a CLI still counts', async () => {
    const wrapper = "import { spawnSync } from 'node:child_process';\n\n/** Runs a statement through the database CLI. */\nfunction runQuery(mode: string, command: string): unknown {\n  return spawnSync('wrangler', ['d1', 'execute', mode, `--command=${command}`]);\n}\n\n";
    const calls = STATEMENTS.map((s) => `  runQuery(mode, '${s}');`).join('\n');
    const found = await tooManyQueries(`${wrapper}${HEAD}/** Writes through the CLI. */\nexport function viaCli(mode: string): void {\n${calls}\n}\n`);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('has 6 queries');
  });

  it('SQL handed to an in-repo wrapper that runs it still counts', async () => {
    const wrapper = '/** Runs a statement. */\nfunction exec(sql: string): void {\n  db.prepare(sql).run();\n}\n\n';
    const calls = STATEMENTS.map((s) => `  exec('${s}');`).join('\n');
    const found = await tooManyQueries(`${HEAD}${wrapper}/** Writes through the wrapper. */\nexport function viaWrapper(): void {\n${calls}\n}\n`);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('has 6 queries');
  });
});
