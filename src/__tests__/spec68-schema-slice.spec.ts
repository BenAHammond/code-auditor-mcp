/**
 * Spec 68 §3.2 — the schema slice, end to end: parse → `schema-usage` +
 * `resolution` → schema rules → findings.
 *
 * This proves the corpus-processor path once: `unknown-table` reads a fact
 * (`resolution`) that is itself *derived* from `ddl-declarations` (DDL), so the
 * slice runs the full §5 chain — per-file schema-usage and ddl-declarations
 * extraction, the resolution reduction, then the rule over both facts. A
 * `ghost_table` reference against a catalog that only declares `users` fires
 * `unknown-table`; a reference to the declared table does not.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runSchemaSlice } from '../phase/runner.js';
import type { InputFile } from '../phase/parseFile.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

function ts(source: string, path = '/fixture/sample.ts'): InputFile {
  return { path, content: source };
}

/** A schema enters the catalog scope through a migration, so scope fixtures keep their DDL in one. */
const MIGRATION = '/fixture/db/migrations/001_init.ts';

describe('Spec 68 §3.2 schema slice (parse → schema-usage + resolution → rules)', () => {
  it('fires unknown-table for a reference absent from the declared catalog', async () => {
    const source = [
      'const migration = `CREATE TABLE users (id INTEGER PRIMARY KEY);`;',
      'export function getGhost() {',
      "  return sql`SELECT * FROM ghost_table`;",
      '}',
    ].join('\n');
    const findings = await runSchemaSlice([ts(source)], {}, 'sqlite');
    expect(findings.map((f) => f.ruleId)).toContain('unknown-table');
    const finding = findings.find((f) => f.ruleId === 'unknown-table')!;
    expect(finding.severity).toBe('critical');
    expect(finding.message).toContain("unknown table 'ghost_table'");
  });

  it('stays quiet when every referenced table is declared', async () => {
    const source = [
      'const migration = `CREATE TABLE users (id INTEGER PRIMARY KEY);`;',
      'export function getUsers() {',
      '  return sql`SELECT * FROM users`;',
      '}',
    ].join('\n');
    const findings = await runSchemaSlice([ts(source)], {}, 'sqlite');
    expect(findings.map((f) => f.ruleId)).toEqual([]);
  });
});

describe('A schema-qualified reference is judged only against a schema a migration declares', () => {
  const source = [
    'const migration = `CREATE TABLE app.notes (id INTEGER PRIMARY KEY); CREATE TABLE tags (id INTEGER PRIMARY KEY);`;',
    'export function warehouse() {',
    '  return sql`SELECT * FROM warehouse.daily_rollup`;',
    '}',
    'export function ghost() {',
    '  return sql`SELECT * FROM app.ghosts`;',
    '}',
  ].join('\n');

  it('a missing table in a schema only a script creates is not judged', async () => {
    const findings = await runSchemaSlice([ts(source, '/fixture/warehouse/setup.ts')], {}, 'postgresql');
    expect(findings.filter((f) => f.ruleId === 'unknown-table').map((f) => f.message).join('\n')).not.toContain('ghosts');
  });

  it('a table in a schema no DDL creates is not reported unknown', async () => {
    const findings = await runSchemaSlice([ts(source)], {}, 'postgresql');
    expect(findings.filter((f) => f.ruleId === 'unknown-table').map((f) => f.message).join('\n')).not.toContain('daily_rollup');
  });

  it('a missing table in a declared schema still is', async () => {
    const findings = await runSchemaSlice([ts(source, MIGRATION)], {}, 'postgresql');
    expect(findings.filter((f) => f.ruleId === 'unknown-table').map((f) => f.message).join('\n')).toContain("'ghosts'");
  });
});

describe('A three-part name is qualified by its database AND schema', () => {
  it('a table in another schema of a declared database is not reported unknown', async () => {
    const source = [
      'const migration = `CREATE TABLE wh.prod.rollups (id INTEGER PRIMARY KEY);`;',
      'export function dev() {',
      '  return sql`SELECT * FROM wh.dev.prompts`;',
      '}',
      'export function ghost() {',
      '  return sql`SELECT * FROM wh.prod.ghosts`;',
      '}',
    ].join('\n');
    const messages = (await runSchemaSlice([ts(source, MIGRATION)], {}, 'postgresql'))
      .filter((f) => f.ruleId === 'unknown-table').map((f) => f.message).join('\n');
    expect(messages).not.toContain('prompts');
    expect(messages).toContain("'ghosts'");
  });
});
