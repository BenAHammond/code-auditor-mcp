import { tempDir } from '../../__tests__/helpers/tempDir.js';
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { toolOwnedTables } from './toolTables.js';

function project(files: Record<string, string>): string {
  const root = tempDir('tool-tables-');
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), content);
  }
  return root;
}

describe('toolOwnedTables', () => {
  it('declares the bookkeeping table of a directly required Go migration tool', () => {
    const root = project({
      'go.mod': 'module x\n\nrequire (\n\tgithub.com/golang-migrate/migrate/v4 v4.19.1\n\tgithub.com/pressly/goose/v3 v3.1.0 // indirect\n)\n',
      'main.go': 'package main\n',
    });
    const tables = toolOwnedTables(root, [path.join(root, 'main.go')]);
    expect(tables).toEqual([{ name: 'schema_migrations', source: 'tool: github.com/golang-migrate/migrate/v4' }]);
  });

  it('declares an npm migration tool\'s tables, and nothing without a tool', () => {
    expect(toolOwnedTables(project({ 'package.json': '{"dependencies":{"knex":"^3"}}' })).map((t) => t.name))
      .toEqual(['knex_migrations', 'knex_migrations_lock']);
    expect(toolOwnedTables(project({ 'package.json': '{"dependencies":{"pg":"^8"}}' }))).toEqual([]);
  });
});
