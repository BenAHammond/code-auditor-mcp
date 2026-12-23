/**
 * A dangerous-looking query call written inside a string literal or a comment
 * (a doc sample, a help text) is text, not a call: dynamic-sql-construction
 * does not report it. The same call inside a template interpolation (`${…}`)
 * is code again and is reported.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runDynamicSqlSlice } from '../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** The dynamic-sql-construction lines reported for one TypeScript file. */
async function reported(source: string): Promise<number[]> {
  const found = await runDynamicSqlSlice([{ path: 'text.ts', content: source }]);
  return found.filter((f) => f.ruleId === 'dynamic-sql-construction').map((f) => f.line ?? 0);
}

/** The import that makes `db` a database handle. */
const IMPORT = "import { db } from './db';\n";
/** A query call that builds its SQL by concatenating a parameter. */
const CALL = 'db.query("SELECT * FROM t WHERE id = " + id)';

describe('dynamic-sql-construction — text is not a call', () => {
  it('reports the call in code (non-vacuous)', async () => {
    expect(await reported(`${IMPORT}export function search(id) {\n  return ${CALL};\n}\n`)).toEqual([3]);
  });

  it('does not report the call written inside a string literal', async () => {
    expect(await reported(`${IMPORT}export function search(id) {\n  return '${CALL}';\n}\n`)).toEqual([]);
  });

  it('does not report the call written inside a comment', async () => {
    expect(await reported(`${IMPORT}export function search(id) {\n  // ${CALL}\n  return id;\n}\n`)).toEqual([]);
  });

  it('reports the call inside a template interpolation', async () => {
    expect(await reported(`${IMPORT}export function search(id) {\n  return \`rows: \${${CALL}}\`;\n}\n`)).toEqual([3]);
  });
});
