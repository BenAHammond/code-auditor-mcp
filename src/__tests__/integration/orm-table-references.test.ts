/**
 * How the audit reads ORM calls as table reads and writes, shown through the
 * lifecycle rules: a table only read is read-never-written, a table only
 * written is written-never-read (naming the verb). Each call form touches its
 * own table, so which tables those rules name says what each form was read as;
 * a form that must not count touches a table nothing else does, and that table
 * must appear in neither rule.
 *
 * Integration suite — the CLI runs in-process on a Prisma project and a
 * Drizzle project.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { auditJson } from '../../../test/hermetic/cliAudit.js';

/** What the lifecycle rules said about one project. */
interface Lifecycle {
  /** Tables read-never-written names. */
  readonly readOnly: string[];
  /** Tables written-never-read names, each with its verb (`orders:insert`). */
  readonly writeOnly: string[];
  /** Tables unknown-table names. */
  readonly unknown: string[];
}

let root: string;

/** The quoted table name a message opens with. */
const tableOf = (message: string): string => (message.match(/'([^']+)'/) ?? [])[1] ?? message;

/**
 * Audits a project and reads its lifecycle findings.
 *
 * @param name - The project's directory name.
 * @param files - Its files by relative path.
 * @returns The lifecycle reading.
 */
async function lifecycleOf(name: string, files: Record<string, string>): Promise<Lifecycle> {
  const proj = path.join(root, name);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(proj, rel)), { recursive: true });
    writeFileSync(path.join(proj, rel), text);
  }
  const out = path.join(root, `${name}-out`);
  const { exitCode } = await auditJson(proj, out, { CODE_AUDITOR_DATA_DIR: path.join(root, `${name}-data`) });
  expect([0, 2]).toContain(exitCode);
  const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
  const violations = Object.values(report.analyzerResults as Record<string, { violations?: Array<{ rule: string; message: string }> }>)
    .flatMap((r) => r.violations ?? []);
  const of = (rule: string): string[] => violations.filter((v) => v.rule === rule).map((v) => v.message);
  return {
    readOnly: [...new Set(of('cross-domain/read-never-written').map(tableOf))].sort(),
    writeOnly: [...new Set(of('cross-domain/written-never-read').map((m) => `${tableOf(m)}:${(m.match(/is written \((\w+)\)/) ?? [])[1] ?? '?'}`))].sort(),
    unknown: [...new Set(of('unknown-table').map(tableOf))].sort(),
  };
}

// ── Prisma ──────────────────────────────────────────────────────────────────

/** Each Prisma operation on its own model: [model, call]. */
const PRISMA_CALLS: ReadonlyArray<readonly [model: string, call: string]> = [
  ['FindManyT', 'prisma.findManyT.findMany({ where: { id: 1 } })'],
  ['FindUniqueT', 'prisma.findUniqueT.findUnique({ where: { id: 1 } })'],
  ['CountT', 'prisma.countT.count({ where: { id: 1 } })'],
  ['AggregateT', 'prisma.aggregateT.aggregate({ _count: { id: true } })'],
  ['CreateT', 'prisma.createT.create({ data: { id: 1 } })'],
  ['CreateManyT', 'prisma.createManyT.createMany({ data: [{ id: 1 }] })'],
  ['UpsertT', 'prisma.upsertT.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } })'],
  ['UpdateT', 'prisma.updateT.update({ where: { id: 1 }, data: { id: 2 } })'],
  ['UpdateManyT', 'prisma.updateManyT.updateMany({ where: {}, data: { id: 2 } })'],
  ['DeleteT', 'prisma.deleteT.delete({ where: { id: 1 } })'],
  ['DeleteManyT', 'prisma.deleteManyT.deleteMany({ where: {} })'],
  ['ContextT', 'ctx.prisma.contextT.delete({ where: { id: 1 } })'],
  ['InStringT', "run('prisma.inStringT.findMany()')"],
  // A delete is a write, but written-never-read only counts tables that receive
  // rows; each deleted table is also read, so the delete shows as the table
  // missing from read-never-written.
  ['DeleteT', 'prisma.deleteT.findMany()'],
  ['DeleteManyT', 'prisma.deleteManyT.findMany()'],
  ['ContextT', 'prisma.contextT.findMany()'],
  ['ServiceT', 'serviceT.findMany()'],
];

/** The Prisma project: a schema and migration declaring every model, and one function per call. */
function prismaProject(): Record<string, string> {
  const models = [...new Set(PRISMA_CALLS.map(([m]) => m))];
  return {
    'package.json': JSON.stringify({ name: 'p', dependencies: { '@prisma/client': '6.1.0', 'better-sqlite3': '^11.0.0' } }),
    'prisma/schema.prisma': [
      'datasource db {\n  provider = "sqlite"\n  url      = "file:./db.sqlite"\n}\n',
      ...models.map((m) => `model ${m} {\n  id Int @id\n}\n`),
    ].join('\n'),
    'prisma/migrations/1_init/migration.sql': models.map((m) => `CREATE TABLE "${m}" ("id" INTEGER NOT NULL PRIMARY KEY);\n`).join(''),
    'src/service.ts': [
      "import { PrismaClient } from '@prisma/client';",
      '',
      'const prisma = new PrismaClient();',
      'declare const ctx: { prisma: PrismaClient };',
      'declare const serviceT: { findMany(): Promise<unknown> };',
      'declare function run(text: string): unknown;',
      'await prisma.$transaction([]);',
      ...PRISMA_CALLS.map(([m, call], i) => `/** Runs ${m}. */\nexport async function op${i}(): Promise<unknown> {\n  return ${call};\n}`),
      '',
    ].join('\n'),
  };
}

// ── Drizzle ─────────────────────────────────────────────────────────────────

/** The Drizzle tables, each touched by one form. */
const DRIZZLE_TABLES = ['d_select', 'd_insert', 'd_update', 'd_delete', 'd_renamed', 'd_object_only', 'd_array', 'd_posts', 'd_comments'];

/** camelCase JS name of a snake_case table. */
const jsName = (t: string): string => t.replace(/_(\w)/g, (_, c: string) => c.toUpperCase());

/** The Drizzle project: a schema module, a querying module, and a module that never imports drizzle-orm. */
function drizzleProject(): Record<string, string> {
  return {
    'package.json': JSON.stringify({ name: 'd', dependencies: { 'drizzle-orm': '^0.36.0', 'better-sqlite3': '^11.0.0' } }),
    'drizzle/0000_init.sql': DRIZZLE_TABLES.map((t) => `CREATE TABLE ${t} (id integer PRIMARY KEY);\n`).join(''),
    'src/schema.ts': [
      "import { sqliteTable, integer } from 'drizzle-orm/sqlite-core';",
      "import { relations } from 'drizzle-orm';",
      '',
      ...DRIZZLE_TABLES.map((t) => `/** The ${t} table. */\nexport const ${jsName(t)} = sqliteTable('${t}', { id: integer('id').primaryKey() });`),
      '',
      '/** Posts have many comments. */',
      'export const dPostsRelations = relations(dPosts, ({ many }) => ({ comments: many(dComments) }));',
      '',
    ].join('\n'),
    'src/queries.ts': [
      "import { eq } from 'drizzle-orm';",
      "import { drizzle } from 'drizzle-orm/better-sqlite3';",
      "import { dSelect, dInsert, dUpdate, dDelete, dRenamed as renamedTable, dArray } from './schema';",
      "import * as schema from './schema';",
      '',
      "const db = drizzle('app.db', { schema });",
      '',
      '/** Every form. */',
      'export async function run(): Promise<unknown[]> {',
      '  return [',
      '    await db.select().from(dSelect).where(eq(dSelect.id, 1)),',
      '    await db.insert(dInsert).values({ id: 1 }),',
      '    await db.update(dUpdate).set({ id: 2 }).where(eq(dUpdate.id, 1)),',
      '    await db.delete(dDelete).where(eq(dDelete.id, 1)),',
      '    await db.select().from(dDelete).where(eq(dDelete.id, 1)),',
      '    await db.select().from(renamedTable).where(eq(renamedTable.id, 1)),',
      '    Array.from(dArray),',
      '    await db.query.dPosts.findMany({ with: { comments: true } }),',
      '  ];',
      '}',
      '',
    ].join('\n'),
    'src/plain.ts': [
      "import { dObjectOnly } from './schema';",
      'declare const db: { select(): { from(t: unknown): Promise<unknown> } };',
      '',
      '/** Reads through a handle this file does not import from drizzle-orm. */',
      'export const objectOnly = (): Promise<unknown> => db.select().from(dObjectOnly);',
      '/** The same shape over a name that is no table object. */',
      'export const notATable = (): Promise<unknown> => db.select().from(nothingDeclared);',
      'declare const nothingDeclared: unknown;',
      '',
    ].join('\n'),
  };
}

describe('how the audit reads ORM calls as table reads and writes', () => {
  let prisma: Lifecycle;
  let drizzle: Lifecycle;

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-orm-refs-')));
    prisma = await lifecycleOf('prisma', prismaProject());
    drizzle = await lifecycleOf('drizzle', drizzleProject());
  }, 300_000);

  afterAll(() => {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('Prisma: findMany/findUnique/count/aggregate read; create/createMany/upsert insert; update/updateMany update; delete/deleteMany delete', () => {
    expect(prisma.readOnly).toEqual(['AggregateT', 'CountT', 'FindManyT', 'FindUniqueT']);
    expect(prisma.writeOnly).toEqual(['CreateManyT:insert', 'CreateT:insert', 'UpdateManyT:update', 'UpdateT:update', 'UpsertT:insert']);
  });

  it('Prisma: a call through a context object counts (its delete writes the table it also reads); one inside a string, a non-client method or $transaction does not', () => {
    const named = [...prisma.readOnly, ...prisma.writeOnly.map((w) => w.split(':')[0]), ...prisma.unknown];
    expect(named).not.toContain('ContextT');
    expect(named).not.toContain('InStringT');
    expect(named).not.toContain('ServiceT');
  });

  it('Drizzle: select reads; insert/update/delete write with their verb; a renamed import counts under its table', () => {
    expect(drizzle.writeOnly).toEqual(['d_insert:insert', 'd_update:update']);
    expect(drizzle.readOnly).toEqual(expect.arrayContaining(['d_select', 'd_renamed']));
    expect(drizzle.readOnly).not.toContain('d_delete');
  });

  it('Drizzle: a relational `with` reads the relation target; Array.from of a table object reads nothing', () => {
    expect(drizzle.readOnly).toEqual(expect.arrayContaining(['d_comments', 'd_posts']));
    expect(drizzle.readOnly).not.toContain('d_array');
  });

  it('Drizzle: a file without the drizzle-orm import still reads a declared table object, and an undeclared name is no table', () => {
    expect(drizzle.readOnly).toContain('d_object_only');
    expect(drizzle.unknown).toEqual([]);
  });
});
