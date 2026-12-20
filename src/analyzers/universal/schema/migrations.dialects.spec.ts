/**
 * The schema analyzer's migration readers (CREATE TABLE columns, foreign keys,
 * migration ops) give the same facts in every SQL dialect. Moved from
 * src/languages/sql/sqlAst.spec.ts: these exercise the analyzers layer, which
 * a languages-layer test must not import.
 */
import { describe, it, expect } from 'vitest';
import {
  parseSql,
  parseSqlProgram,
  parseSqlProgramTolerant,
  collectTypedRelations,
  truncateConflictClause,
  normalizePositionalParams,
  normalizeSqliteTextLength,
  normalizeWarehouseColumnTypes,
  normalizeEscapeClause,
  normalizeLimitOffsetPlaceholders,
  normalizeNumberedDollarParams,
  readsABatchOfRows,
  BOUND_LIMIT,
  normalizeVirtualTable,
  stripCollateClauses,
  rewriteMatchOperator,
  splitSqlStatements,
  extractTableNames,
  cteNames,
  whereFacts,
  isWriteStatement,
  isMassWriteStatement,
  isUpsertStatement,
  insertColumns,
  hasTenantPredicate,
  whereColumnRefs,
  isDdlStatement,
  ddlTableNames,
  ddlColumnDefinitions,
  ddlForeignKeys,
  normalizeImplicitReferences,
  normalizeConstraintTiming,
  normalizePlaceholderCasts,
  normalizeInsertTargetAlias,
  routineBodyRelations,
} from '../../../languages/sql/sqlAst.js';

const TENANT = new Set(['org_id', 'organization_id', 'tenant_id', 'workspace_id']);

// The dialect is a required parameter now (there is no default to lean on), so
// every fixture below names sqlite explicitly through these shims rather than
// calling parseSql/parseSqlProgram with a bare string.
function sql(text: string): ReturnType<typeof parseSql> {
  return parseSql(text, 'sqlite');
}
function program(text: string): ReturnType<typeof parseSqlProgram> {
  return parseSqlProgram(text, 'sqlite');
}

import { extractDdlTableColumns, extractDdlForeignKeys, parseMigrationOps } from './migrations.js';
describe('column names read the same in every dialect', () => {
  // node-sql-parser gives PostgreSQL column refs as `{ expr: { value } }` and
  // SQLite/MySQL as a plain string; every extractor must read both.
  it.each(['sqlite', 'mysql', 'postgresql'] as const)('%s: WHERE columns', (dialect) => {
    const r = parseSql('SELECT * FROM projects WHERE org_id = $1 AND status = $2', dialect);
    const ast = Array.isArray(r.ast) ? r.ast[0] : r.ast;
    expect([...whereColumnRefs(ast as never)].sort()).toEqual(['org_id', 'status']);
  });

  it.each(['sqlite', 'mysql', 'postgresql'] as const)('%s: CREATE TABLE columns', (dialect) => {
    const cols = extractDdlTableColumns('CREATE TABLE projects (id TEXT PRIMARY KEY, org_id TEXT NOT NULL);', dialect);
    expect(cols.projects).toEqual(['id', 'org_id']);
  });
});

describe('A column-less REFERENCES names the referenced primary key', () => {
  it('a table whose foreign key omits the referenced columns is created, with no invented target column', () => {
    const ddl = 'CREATE TABLE line_items (\n  tenant_id TEXT NOT NULL,\n  order_id TEXT NOT NULL,\n  FOREIGN KEY (tenant_id, order_id) REFERENCES orders\n);';
    expect(parseMigrationOps(ddl, 'postgresql')).toEqual([{ op: 'CREATE', table: 'line_items' }]);
    expect(extractDdlForeignKeys(ddl, 'postgresql').line_items.map((fk) => fk.refColumn)).toEqual(['', '']);
  });

  it('rewrites only column-less references, outside string literals', () => {
    expect(normalizeImplicitReferences('x int REFERENCES bar (id), y int REFERENCES "s"."c" ON DELETE CASCADE'))
      .toBe('x int REFERENCES bar (id), y int REFERENCES "s"."c" (__referenced_primary_key__) ON DELETE CASCADE');
    expect(normalizeImplicitReferences("x text DEFAULT 'REFERENCES b'")).toBe("x text DEFAULT 'REFERENCES b'");
  });
});

describe('Constraint timing carries no schema fact', () => {
  it('a table whose foreign key is DEFERRABLE INITIALLY DEFERRED is created', () => {
    const ddl = 'CREATE TABLE state (a TEXT, b TEXT, FOREIGN KEY (a, b) REFERENCES versions (a, b)\n    DEFERRABLE INITIALLY DEFERRED\n);';
    expect(parseMigrationOps(ddl, 'postgresql')).toEqual([{ op: 'CREATE', table: 'state' }]);
  });

  it('strips every timing spelling, never inside a string literal', () => {
    expect(normalizeConstraintTiming('x REFERENCES v (a) NOT DEFERRABLE, y REFERENCES w (b) INITIALLY IMMEDIATE'))
      .toBe('x REFERENCES v (a), y REFERENCES w (b)');
    expect(normalizeConstraintTiming("note TEXT DEFAULT 'deferrable'")).toBe("note TEXT DEFAULT 'deferrable'");
  });
});

describe('normalizeWarehouseColumnTypes: warehouse column types read as standard types in CREATE TABLE', () => {
  it('rewrites zoned timestamps, VARIANT/OBJECT and NUMBER in column-definition position', () => {
    expect(
      normalizeWarehouseColumnTypes(
        'CREATE OR REPLACE TRANSIENT TABLE wh.prod.events (id NUMBER(38,0), seen TIMESTAMP_NTZ, at TIMESTAMP_LTZ(9), body VARIANT, meta OBJECT, n NUMBER NOT NULL)',
      ),
    ).toBe('CREATE OR REPLACE TRANSIENT TABLE wh.prod.events (id DECIMAL(38,0), seen TIMESTAMP, at TIMESTAMP, body JSON, meta JSON, n DECIMAL NOT NULL)');
  });

  it('leaves names, quoted identifiers and string literals alone', () => {
    expect(normalizeWarehouseColumnTypes(`CREATE TABLE t (number INT, "Variant" VARIANT, note VARCHAR DEFAULT 'a, b NUMBER')`)).toBe(
      `CREATE TABLE t (number INT, "Variant" JSON, note VARCHAR DEFAULT 'a, b NUMBER')`,
    );
  });

  it('leaves a statement that is not CREATE TABLE alone', () => {
    const query = 'SELECT a, b number FROM t WHERE x = 1';
    expect(normalizeWarehouseColumnTypes(query)).toBe(query);
  });

  it('a Postgres-dialect corpus reads the tables and columns of a warehouse CREATE TABLE', () => {
    const sql = 'CREATE TABLE IF NOT EXISTS wh.prod.events (id NUMBER(38,0) NOT NULL, seen TIMESTAMP_NTZ, body VARIANT);';
    expect(parseMigrationOps(sql, 'postgresql').map((op) => [op.op, op.table, op.schema])).toEqual([['CREATE', 'events', 'wh.prod']]);
    expect(extractDdlTableColumns(sql, 'postgresql').events).toEqual(['id', 'seen', 'body']);
  });
});
