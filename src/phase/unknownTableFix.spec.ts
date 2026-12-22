/** unknown-table: with no near name to suggest, the fix says how to resolve it. */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runSchemaSlice } from './runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('unknown-table resolution', () => {
  it('names the migration, schema.knownTables, and fixing the reference', async () => {
    const files = [
      { path: '/p/migrations/001.sql', content: 'CREATE TABLE users (id INTEGER PRIMARY KEY);\n' },
      { path: '/p/src/store.ts', content: "import { db } from './db';\nexport const all = () => db.prepare('SELECT * FROM zebra_feed').all();\nexport const one = () => db.prepare('SELECT * FROM users').get();\n" },
    ];
    const found = (await runSchemaSlice(files, {}, 'sqlite')).filter((f) => f.ruleId === 'unknown-table');
    expect(found).toHaveLength(1);
    expect(found[0].resolution?.summary).toBe(
      "No migration or schema file in the audit creates 'zebra_feed'. Add the migration that creates it; if another system creates it (a warehouse, another service), list it in `schema.knownTables` in .codeauditor.json; otherwise fix the reference to a table that exists.",
    );
  });
});
