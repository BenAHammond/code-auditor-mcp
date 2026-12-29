/**
 * A database handle a module exports with `export = db` is that module's
 * default: imported as `import db from './db'` or `import db = require('./db')`
 * it is the same handle, so an interpolated query on it is SQL injection.
 * Hermetic: in-memory project.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runAudit } from '../../auditRunner.js';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';

type Violation = { rule?: string; file: string; suggestion?: string };
const dirs: string[] = [];
beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const DB = "import { Pool } from 'pg';\nconst db = new Pool();\n";
const handler = (importLine: string) => `${importLine}\n/** Get. @param id - id. @returns rows. */\nexport async function get(id: string) {\n  return db.query(\`SELECT * FROM users WHERE name = '\${id}'\`);\n}\n`;

/**
 * Audit a project of the given files.
 * @returns Every finding, with its file relative to the project.
 */
async function audit(files: Record<string, string>): Promise<Violation[]> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-export-eq-')));
  dirs.push(dir);
  for (const [rel, content] of Object.entries({ 'package.json': '{"name":"w","type":"module","dependencies":{"pg":"*"}}\n', ...files })) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  const result = await runAudit({ projectRoot: dir } as never);
  return Object.values((result as { analyzerResults?: Record<string, { violations?: Violation[] }> }).analyzerResults ?? {})
    .flatMap((a) => a.violations ?? [])
    .map((v) => ({ ...v, file: v.file.slice(dir.length + 1) }));
}

/**
 * Audit src/db.ts (`DB` plus `exportLine`) beside src/h.ts importing it with `importLine`.
 * @returns The rules reported on src/h.ts.
 */
async function handlerRules(exportLine: string, importLine: string): Promise<string[]> {
  const found = await audit({ 'src/db.ts': `${DB}${exportLine}\n`, 'src/h.ts': handler(importLine) });
  return found.filter((v) => v.file === 'src/h.ts').map((v) => v.rule ?? '');
}

describe('a handle exported with export =', () => {
  it.each([
    ['export default, imported as a default', 'export default db;', "import db from './db';"],
    ['export =, imported as a default', 'export = db;', "import db from './db';"],
    ['export =, imported with import = require', 'export = db;', "import db = require('./db');"],
  ])('is the database handle: %s', async (_label, exportLine, importLine) => {
    expect(await handlerRules(exportLine, importLine)).toContain('sql-injection-risk');
  }, 60_000);
});

// `import x = require('m')` binds the module's whole CommonJS export: its own declaration kind.
describe('an import x = require() statement', () => {
  const user = (imports: string) => `${imports}\n/** Reports whether the config file exists and reads it. */\nexport function f(): unknown {\n  return [fs, readFileSync];\n}\n`;
  it.each([
    ['an ES named import of the same module', "import fs = require('fs');\nimport { readFileSync } from 'fs';"],
    ['an import type = require beside a value import', "import type fs = require('./t');\nimport { readFileSync } from './t';"],
    ['an ES namespace import of the same module', "import fs = require('path');\nimport * as readFileSync from 'path';"],
    ['a value require, being import type = require', "import type fs = require('./t');\nimport readFileSync = require('./t');"],
  ])('is no duplicate of %s', async (_label, imports) => {
    const found = await audit({ 'src/t.ts': 'export const readFileSync = 1;\n', 'src/a.ts': user(imports) });
    expect(found.filter((v) => v.rule === 'duplicate-import')).toEqual([]);
  }, 60_000);

  it('is a duplicate of a second require of the same module, with no merged statement offered', async () => {
    const found = await audit({ 'src/a.ts': user("import fs = require('fs');\nimport readFileSync = require('fs');") });
    const dup = found.filter((v) => v.rule === 'duplicate-import');
    expect(dup).toHaveLength(1);
    expect(dup[0].suggestion).not.toContain('import fs,');
  }, 60_000);

  it('is an import edge: two modules requiring each other are a cycle', async () => {
    const found = await audit({
      'src/a.ts': "import b = require('./b');\n/** The first half of the pair, doubled. */\nexport const a = 1;\n/** Reads the other half. */\nexport function readB(): unknown {\n  return b;\n}\n",
      'src/b.ts': "import a = require('./a');\n/** The second half of the pair. */\nexport const b = 2;\n/** Reads the other half. */\nexport function readA(): unknown {\n  return a;\n}\n",
    });
    expect(found.filter((v) => v.rule === 'circular-dependency').map((v) => v.file)).toHaveLength(1);
  }, 60_000);

  it('makes the module it requires referenced', async () => {
    const found = await audit({ 'src/d.ts': 'const value = 1;\nexport = value;\n', 'src/e.ts': "import d = require('./d');\n/** Doubles the shared value for display. */\nexport function f(): number {\n  return d * 2;\n}\n" });
    expect(found.filter((v) => v.rule === 'unreferenced-module').map((v) => v.file)).toEqual(['src/e.ts']);
  }, 60_000);
});
