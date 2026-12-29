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

type Violation = { rule?: string; file: string };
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
 * Audit src/db.ts (`DB` plus `exportLine`) beside src/h.ts importing it with `importLine`.
 * @returns The rules reported on src/h.ts.
 */
async function handlerRules(exportLine: string, importLine: string): Promise<string[]> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-export-eq-')));
  dirs.push(dir);
  const files = {
    'package.json': '{"name":"w","type":"module","dependencies":{"pg":"*"}}\n',
    'src/db.ts': `${DB}${exportLine}\n`,
    'src/h.ts': handler(importLine),
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  const result = await runAudit({ projectRoot: dir } as never);
  return Object.values((result as { analyzerResults?: Record<string, { violations?: Violation[] }> }).analyzerResults ?? {})
    .flatMap((a) => a.violations ?? [])
    .filter((v) => v.file.endsWith('src/h.ts'))
    .map((v) => v.rule ?? '');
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
