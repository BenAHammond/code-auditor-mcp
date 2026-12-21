/**
 * Block 2 — `stale-table-reference`: a DROP inside a test/spec file is not a
 * production table lifecycle event.
 *
 * `replayDdlDeclarations` is the shared pass both the `resolution` (known-table
 * set) and `migration-history` (drop provenance) corpus producers reduce, so a
 * test-file DROP that slips into it would mark a production table dropped and
 * turn every later reference into a `stale-table-reference` false positive. The
 * fix skips test/spec files before replay: a `DROP TABLE users` in
 * `codeIndexDB-security.spec.ts` neither removes `users` from the known set nor
 * records a drop-provenance entry. A DROP in a real migration (`migrations/`) is
 * unaffected.
 */

import { describe, it, expect } from 'vitest';
import { replayDdlDeclarations, parseMigrationOps, forwardMigrationSource } from './migrations.js';
import { isSystemTable } from '../../../core/schemaNames.js';
import type { MigrationOp } from './types.js';

function file(filePath: string, ops: MigrationOp[]) {
  return { filePath, ops };
}

describe('replayDdlDeclarations — test/spec DROPs are not production lifecycle', () => {
  it('a DROP in a .spec.ts file does not remove the table or record drop provenance', () => {
    const { netTables, dropProvenance } = replayDdlDeclarations([
      file('migrations/001_init.sql', [{ op: 'CREATE', table: 'users' }]),
      file('src/__tests__/codeIndexDB-security.spec.ts', [{ op: 'DROP', table: 'users' }]),
    ]);
    expect(netTables.map((t) => t.name)).toContain('users');
    expect(dropProvenance.has('users')).toBe(false);
  });

  it('a DROP in a production migration still removes the table and records provenance', () => {
    const { netTables, dropProvenance } = replayDdlDeclarations([
      file('migrations/001_init.sql', [{ op: 'CREATE', table: 'users' }]),
      file('migrations/002_drop_users.sql', [{ op: 'DROP', table: 'users' }]),
    ]);
    expect(netTables.map((t) => t.name)).not.toContain('users');
    expect(dropProvenance.get('users')?.migrationFile).toBe('migrations/002_drop_users.sql');
  });

  it('a DROP in a test/ directory or __tests__/ segment is also skipped', () => {
    const { netTables, dropProvenance } = replayDdlDeclarations([
      file('migrations/001_init.sql', [{ op: 'CREATE', table: 'users' }]),
      file('tests/drop-users.test.ts', [{ op: 'DROP', table: 'users' }]),
    ]);
    expect(netTables.map((t) => t.name)).toContain('users');
    expect(dropProvenance.has('users')).toBe(false);
  });
});

describe('parseMigrationOps — FTS5 virtual tables are recovered as CREATE ops', () => {
  it('recovers a CREATE VIRTUAL TABLE header the SQL parser rejects', () => {
    const ops = parseMigrationOps(
      'CREATE VIRTUAL TABLE functions_fts USING fts5(name, body, tokenize="porter unicode61");',
      'sqlite',
    );
    expect(ops).toContainEqual({ op: 'CREATE', table: 'functions_fts' });
  });

  it('a dropped-and-recreated virtual table nets to known, not dropped', () => {
    const source = [
      'CREATE VIRTUAL TABLE functions_fts USING fts5(name, body);',
      'DROP TABLE functions_fts;',
      'CREATE VIRTUAL TABLE functions_fts USING fts5(name, body);',
    ].join('\n');
    const { netTables, dropProvenance } = replayDdlDeclarations([
      file('migrations/001_init.sql', parseMigrationOps(source, 'sqlite')),
    ]);
    expect(netTables.map((t) => t.name)).toContain('functions_fts');
    expect(dropProvenance.has('functions_fts')).toBe(false);
  });
});

describe('parseMigrationOps — a null dialect abstains, it does not guess sqlite', () => {
  it('emits no ops for an undetermined dialect, even for valid sqlite DDL', () => {
    // The DDL is valid sqlite, but the corpus named no dialect. Parsing it under
    // sqlite would be a guess that a pg+mysql-ambiguous corpus never suggested.
    const source = 'CREATE TABLE a (id INT); ALTER TABLE a RENAME TO b; DROP TABLE b;';
    expect(parseMigrationOps(source, null)).toEqual([]);
  });

  it('emits no FTS5 recovery ops for a null dialect', () => {
    expect(
      parseMigrationOps('CREATE VIRTUAL TABLE f USING fts5(name);', null),
    ).toEqual([]);
  });

  it('still extracts ops under a named dialect', () => {
    expect(parseMigrationOps('CREATE TABLE a (id INT);', 'sqlite')).toEqual([
      { op: 'CREATE', table: 'a' },
    ]);
  });
});

describe('parseMigrationOps — comments must not desynchronize statement splitting', () => {
  it('an apostrophe in a -- line comment does not swallow later DDL statements', () => {
    // The apostrophe in "don't" used to open a string literal that the splitter
    // never closed, collapsing every `;` after it into one statement — the
    // producer emitted only the first op. A comment must never affect splitting.
    const source = [
      "-- Relax the FK -- build_id values that don't map to stadium_builds.",
      'ALTER TABLE articles RENAME TO articles_old;',
      'CREATE TABLE articles (id INTEGER PRIMARY KEY);',
      'DROP TABLE legacy_articles;',
    ].join('\n');
    const ops = parseMigrationOps(source, 'sqlite');
    expect(ops).toContainEqual({ op: 'RENAME', table: 'articles', newTable: 'articles_old' });
    expect(ops).toContainEqual({ op: 'CREATE', table: 'articles' });
    expect(ops).toContainEqual({ op: 'DROP', table: 'legacy_articles' });
  });

  it('a semicolon inside a block comment is prose, not a statement boundary', () => {
    const source = [
      '/* drop it; keep it */',
      'DROP TABLE a;',
      'DROP TABLE b;',
    ].join('\n');
    const ops = parseMigrationOps(source, 'sqlite');
    expect(ops).toContainEqual({ op: 'DROP', table: 'a' });
    expect(ops).toContainEqual({ op: 'DROP', table: 'b' });
  });
});

describe('Rollback halves are not forward history', () => {
  it('a later migration\'s .down.sql DROP does not make the table stale', () => {
    const { netTables, dropProvenance } = replayDdlDeclarations([
      file('migrations/071_events.up.sql', [{ op: 'CREATE', table: 'events' }]),
      file('migrations/072_more.up.sql', [{ op: 'CREATE', table: 'notes' }]),
      file('migrations/072_more.down.sql', [{ op: 'DROP', table: 'notes' }, { op: 'DROP', table: 'events' }]),
    ]);
    expect(netTables.map((t) => t.name).sort()).toEqual(['events', 'notes']);
    expect(dropProvenance.size).toBe(0);
  });

  it('a goose or dbmate file\'s down section is cut before parsing', () => {
    const goose = '-- +goose Up\nCREATE TABLE notes (id int);\n-- +goose Down\nDROP TABLE notes;\n';
    expect(forwardMigrationSource(goose)).toBe('-- +goose Up\nCREATE TABLE notes (id int);\n');
    expect(parseMigrationOps(goose, 'postgresql').map((o) => o.op)).toEqual(['CREATE']);
    const dbmate = '-- migrate:up\nCREATE TABLE tags (id int);\n\n-- migrate:down\nDROP TABLE tags;\n';
    expect(parseMigrationOps(dbmate, 'postgresql').map((o) => o.op)).toEqual(['CREATE']);
  });
});

describe('Engine-reserved catalog names', () => {
  it('every pg_ and sqlite_ relation is a system table; a user table is not', () => {
    for (const t of ['pg_class', 'pg_namespace', 'pg_stat_activity', 'sqlite_master', 'sqlite_schema', 'pg_catalog.pg_proc']) {
      expect(isSystemTable(t)).toBe(true);
    }
    for (const t of ['pages', 'pgx_jobs', 'events']) expect(isSystemTable(t)).toBe(false);
  });
});

describe('replayDdlDeclarations — a script outside the migration history never replaces a migration table', () => {
  const create = (filePath: string, table: string, columns: string[]) => ({
    filePath,
    ops: [{ op: 'CREATE', table } as MigrationOp],
    tableColumns: { [table]: columns },
  });

  it('keeps the migration columns when a later-sorting script creates the same name', () => {
    const { netTables } = replayDdlDeclarations([
      create('backend/migrations/044_exposures.up.sql', 'exposures', ['id', 'event_id', 'user_id']),
      create('backend/scripts/sql/2026-10-21_warehouse.sql', 'exposures', ['id', 'tenant_id']),
    ]);
    const t = netTables.find((x) => x.name === 'exposures')!;
    expect(t.columns).toEqual(['id', 'event_id', 'user_id']);
    expect(t.source).toBe('backend/migrations/044_exposures.up.sql');
  });

  it('treats an upper-case script name as the same unquoted name', () => {
    const { netTables } = replayDdlDeclarations([
      create('backend/migrations/044_exposures.up.sql', 'exposures', ['id', 'event_id']),
      create('backend/scripts/sql/2026-10-21_warehouse.sql', 'EXPOSURES', ['ID', 'TENANT_ID']),
    ]);
    expect(netTables.map((x) => x.name)).toEqual(['exposures']);
    expect(netTables[0].columns).toEqual(['id', 'event_id']);
  });

  it('still lets a later migration replace an earlier one', () => {
    const { netTables } = replayDdlDeclarations([
      create('migrations/001_a.sql', 'items', ['id']),
      create('migrations/002_b.sql', 'items', ['id', 'tenant_id']),
    ]);
    expect(netTables.find((x) => x.name === 'items')!.columns).toEqual(['id', 'tenant_id']);
  });

  it('declares a table a script creates after a migration dropped it', () => {
    const { netTables } = replayDdlDeclarations([
      create('migrations/001_a.sql', 'items', ['id']),
      { filePath: 'migrations/002_drop.sql', ops: [{ op: 'DROP', table: 'items' } as MigrationOp] },
      create('scripts/9999_rebuild.sql', 'items', ['id', 'label']),
    ]);
    expect(netTables.find((x) => x.name === 'items')!.columns).toEqual(['id', 'label']);
  });

  it('uses the script definition when no migration declares the table', () => {
    const { netTables } = replayDdlDeclarations([
      create('scripts/2026-10-21_warehouse.sql', 'events', ['id', 'tenant_id']),
    ]);
    expect(netTables.find((x) => x.name === 'events')!.columns).toEqual(['id', 'tenant_id']);
  });
});
