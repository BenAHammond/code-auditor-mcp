/**
 * Characterisation of `isSafeDynamicPart` — the single discriminant that decides
 * `sql-injection-risk` on both the eager and non-eager paths.
 *
 * `isSafeDynamicPart` (UniversalDataAccessAnalyzer.ts) delegates to the adapter's
 * `isSafeInterpolation` (TreeSitterTypeScriptAdapter.ts, the `TsSafetyAnalysis`
 * slice), which recursively classifies an interpolated expression as *provably
 * structural* (safe) or *value-bearing / unclassifiable* (keeps the finding).
 * Nothing had ever asserted what it accepts and rejects, so these tests pin both
 * directions end-to-end through `runDataAccessSlice` — the same harness the real
 * rule runs in — never by calling the helper directly.
 *
 * Each snippet declares a real handle (`mysql2/promise` connection, the same shape
 * the Spec 70 scope-clause suite's positive control uses) so the site resolves as
 * a DB handle and `sql-injection-risk` is *in play* — a clean result is therefore
 * the interpolation being cleared, not the handle failing to resolve.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runDataAccessSlice } from '../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** A resolved handle + dynamic SQL prefix. The interpolation under test is the
 *  only variable: every snippet keeps the same handle and a SQL-keyword-bearing
 *  template so a 0-result is attributable to the interpolation, not to the site
 *  failing to resolve or the template lacking SQL keywords. */
const HANDLE = `import mysql from 'mysql2/promise';
const connection = await mysql.createConnection({ host: 'localhost', user: 'u', password: 'p', database: 'd' });
`;

/** Run the data-access slice over one snippet and count sql-injection-risk. */
async function inj(code: string): Promise<number> {
  const findings = await runDataAccessSlice([{ path: 'f.ts', content: code }], undefined, null);
  return findings.filter((f) => f.ruleId === 'sql-injection-risk').length;
}

describe('isSafeDynamicPart — value-bearing forms must be flagged', () => {
  it('a bare identifier holding a request value', async () => {
    const code = `${HANDLE}export function search(id: string) {
  return connection.execute(\`SELECT * FROM t WHERE id = \${id}\`);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('a property access on a request object', async () => {
    const code = `${HANDLE}export function search(req: { body: { id: string } }) {
  return connection.execute(\`SELECT * FROM t WHERE id = \${req.body.id}\`);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it("a function call whose return value isn't provably literal", async () => {
    const code = `${HANDLE}function getInput(): string { return String(Date.now()); }
export function search() {
  return connection.execute(\`SELECT * FROM t WHERE id = \${getInput()}\`);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('a ternary where one branch is value-bearing', async () => {
    const code = `${HANDLE}export function search(id: string, constrained: boolean) {
  return connection.execute(\`SELECT * FROM t WHERE x = \${constrained ? 'const' : id}\`);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('a nested template literal carrying a value', async () => {
    const code = `${HANDLE}export function search(id: string) {
  return connection.execute(\`SELECT * FROM t WHERE x = \${'prefix-' + id}\`);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('string concatenation mixing a literal and a variable', async () => {
    const code = `${HANDLE}export function search(id: string) {
  return connection.execute('SELECT * FROM t WHERE x = ' + id + ' LIMIT 1');
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('an array .join over a non-literal array', async () => {
    const code = `${HANDLE}export function search(ids: string[]) {
  return connection.execute(\`SELECT * FROM t WHERE id IN (\${ids.join(', ')})\`);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });
});

describe('isSafeDynamicPart — structural forms must stay clean', () => {
  it("a `.map(() => '?')` placeholder list", async () => {
    const code = `${HANDLE}export function search(ids: string[]) {
  return connection.execute(\`SELECT * FROM t WHERE id IN (\${ids.map(() => '?').join(', ')})\`, ids);
}
`;
    expect(await inj(code)).toBe(0);
  });

  it('a `.join` over an in-code literal array', async () => {
    const code = `${HANDLE}export function search() {
  return connection.execute(\`SELECT * FROM t WHERE \${['x = ?', 'y = ?'].join(' AND ')}\`);
}
`;
    expect(await inj(code)).toBe(0);
  });

  it('a module-level const holding a literal clause', async () => {
    const code = `${HANDLE}const WHERE_CLAUSE = 'WHERE x = ?';
export function search() {
  return connection.execute(\`SELECT * FROM t \${WHERE_CLAUSE}\`);
}
`;
    expect(await inj(code)).toBe(0);
  });

  it('a function whose body returns only literals and `?`', async () => {
    const code = `${HANDLE}function colClause(col: string) { return col + ' = ?'; }
export function search() {
  return connection.execute(\`SELECT * FROM t WHERE \${colClause('x')}\`);
}
`;
    expect(await inj(code)).toBe(0);
  });

  it('a `.join` over a locally-built array of `col = $N` placeholder counters', async () => {
    // The clause-template idiom: column names and bind-parameter indices are
    // hardcoded/derived from a local `paramIndex++` counter, while the *values*
    // flow out-of-band through the bind array. `${paramIndex++}` is numeric
    // (ToNumeric), so the interpolated text is only `col = $2, col = $3, …` —
    // structural, never value-bearing. Red before the `update_expression` arm.
    const code = `${HANDLE}export function save(progress: { startedAt?: string }) {
  const setClause: string[] = [];
  const values: unknown[] = ['jobId'];
  let paramIndex = 2;
  if (progress.startedAt !== undefined) {
    setClause.push(\`started_at = \${paramIndex++}\`);
    values.push(progress.startedAt);
  }
  if (setClause.length > 0) {
    setClause.push('updated_at = NOW()');
    return connection.execute(\`UPDATE t SET \${setClause.join(', ')} WHERE id = $1\`, values);
  }
}
`;
    expect(await inj(code)).toBe(0);
  });
});

describe('isSafeDynamicPart — Directive K item 3: declaration resolution', () => {
  // `sql-injection-risk` must consult declaration resolution before a verdict:
  // an interpolated value that resolves to a validating-throw-guarded value or a
  // loop variable over a hardcoded literal array is structural, not attacker
  // data. These are the two fixtures the feedback run flagged.

  it('a value validated by a regex `.test()` throw (schema-name whitelist)', async () => {
    const code = `${HANDLE}function schemaName(): string {
  const s = process.env.CAG_SCHEMA ?? 'crowd_answer_game_dev';
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) { throw new Error('invalid schema'); }
  return s;
}
export function migrate() {
  const schema = schemaName();
  return connection.execute(\`SELECT count(*) AS n FROM "\${schema}".schema_migrations\`);
}
`;
    expect(await inj(code)).toBe(0);
  });

  it('a loop variable iterating an inline hardcoded literal array', async () => {
    const code = `${HANDLE}export function migrate() {
  for (const target of ['crowd_answer_game_dev', 'crowd_answer_game_test']) {
    connection.execute(\`SELECT count(*) AS n FROM \${target}.questions\`);
  }
}
`;
    expect(await inj(code)).toBe(0);
  });
});

describe('isSafeDynamicPart — the deleted substring short-circuit must not clear value-bearing interpolations', () => {
  // Each query's *text* contains one of the removed `parameterizedQueries`
  // magic strings, but the `${…}` interpolation is value-bearing. The deleted
  // `checkQuerySecurity` shortcut (`text.includes(p)`) used to return
  // `parameterized: true` before isSafeDynamicPart ran — a false negative. These
  // are red until the short-circuit is gone: each must now flag.

  it('a query whose text contains the word "prepared"', async () => {
    // `prepared_at` is a column name, not a parameterization mechanism.
    const code = `${HANDLE}export function search(id: string) {
  return connection.execute(\`SELECT * FROM orders WHERE prepared_at >= \${id}\`);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('a query whose text contains the word "parameterized"', async () => {
    const code = `${HANDLE}export function search(id: string) {
  return connection.execute(\`SELECT * FROM orders WHERE parameterized_at >= \${id}\`);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it("a query whose text contains '$1' inside a literal like '$100'", async () => {
    const code = `${HANDLE}export function search(id: string) {
  return connection.execute(\`SELECT * FROM orders WHERE price > $100 AND id = \${id}\`);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it("a query whose text contains ':param' as a literal", async () => {
    const code = `${HANDLE}export function search(id: string) {
  return connection.execute(\`SELECT * FROM orders WHERE note = ':param' AND id = \${id}\`);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });
});

describe('values the code itself controls', () => {
  const RELATIONS = `const PROD = 'prod.orders'; const RAW = 'raw.orders';\nasync function probe() { return true; }\n`;

  it('an async helper whose every return is a constant', async () => {
    const code = `${HANDLE}${RELATIONS}async function relation() { return (await probe()) ? PROD : RAW; }
export async function q(id: string) {
  const rel = await relation();
  return connection.execute('SELECT a FROM ' + rel + ' WHERE id = ?', [id]);
}
`;
    expect(await inj(code)).toBe(0);
  });

  it('a parameter checked against an identifier-only pattern', async () => {
    const code = `${HANDLE}const STAGE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export function drop(stage: string) {
  if (!STAGE.test(stage)) throw new Error('bad stage');
  return connection.execute('DROP STAGE ' + stage);
}
`;
    expect(await inj(code)).toBe(0);
  });

  it('a private field checked in the constructor, as a parameter property', async () => {
    const code = `${HANDLE}export class Store {
  constructor(private stage: string) { if (!/^[A-Z_]+$/.test(stage)) throw new Error('bad stage'); }
  ensure() { return connection.execute('CREATE STAGE IF NOT EXISTS ' + this.stage); }
}
`;
    expect(await inj(code)).toBe(0);
  });

  it('a private field assigned from a checked parameter', async () => {
    const code = `${HANDLE}export class Store {
  private stage: string;
  constructor(stage: string) { if (!/^[A-Z_]+$/.test(stage)) throw new Error('bad stage'); this.stage = stage; }
  ensure() { return connection.execute('CREATE STAGE IF NOT EXISTS ' + this.stage); }
}
`;
    expect(await inj(code)).toBe(0);
  });
});

describe('a guard is judged by its body, never its name', () => {
  it('a rest parameter checked per element by a validator of the file', async () => {
    const code = `${HANDLE}function assertTable(...names: string[]): void {
  for (const n of names) if (!/^[a-z_]+$/.test(n)) throw new Error(n);
}
export function drop(stage: string) {
  assertTable(stage);
  return connection.execute('DROP STAGE ' + stage);
}
`;
    expect(await inj(code)).toBe(0);
  });

  it('a lookup in a constant table keyed by identifiers, missing keys thrown', async () => {
    const code = `${HANDLE}const STAGES = { raw: { days: 1 }, 'clean': { days: 7 } };
function stageConfig(stage: string) {
  const cfg = STAGES[stage];
  if (!cfg) throw new Error('unknown stage');
  return cfg;
}
function assertStage(stage: string): void {
  stageConfig(stage);
}
export function drop(stage: string) {
  assertStage(stage);
  return connection.execute('DROP STAGE ' + stage);
}
`;
    expect(await inj(code)).toBe(0);
  });

  it('a constant table with a key that is not identifier text', async () => {
    const code = `${HANDLE}const STAGES = { raw: 1, 'raw; DROP TABLE x': 2 };
function assertStage(stage: string): void {
  if (!STAGES[stage]) throw new Error('unknown stage');
}
export function drop(stage: string) {
  assertStage(stage);
  return connection.execute('DROP STAGE ' + stage);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('a function of the file named like a guard that checks nothing', async () => {
    const code = `${HANDLE}function ensureTable(t: string): boolean { return t.length > 0; }
export function drop(stage: string) {
  ensureTable(stage);
  return connection.execute('DROP STAGE ' + stage);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('a guard-named method on an object that is not a module import', async () => {
    const code = `${HANDLE}const Validators = { assertTable(t: string) { return t; } };
export function drop(stage: string) {
  Validators.assertTable(stage);
  return connection.execute('DROP STAGE ' + stage);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('an imported guard whose module is not in the run', async () => {
    const code = `${HANDLE}import { assertTable } from './not-in-this-run';
export function drop(stage: string) {
  assertTable(stage);
  return connection.execute('DROP STAGE ' + stage);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });
});

describe('checks that do not settle a value', () => {
  it('a pattern that admits any text', async () => {
    const code = `${HANDLE}export function drop(stage: string) {
  if (!/^.+$/.test(stage)) throw new Error('bad stage');
  return connection.execute('DROP STAGE ' + stage);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('a multiline pattern, anchored per line', async () => {
    const code = `${HANDLE}export function drop(stage: string) {
  if (!/^[a-z]+$/m.test(stage)) throw new Error('bad stage');
  return connection.execute('DROP STAGE ' + stage);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('a check that runs on only one branch', async () => {
    const code = `${HANDLE}export function drop(stage: string, strict: boolean) {
  if (strict) { if (!/^[a-z_]+$/.test(stage)) throw new Error('bad stage'); }
  return connection.execute('DROP STAGE ' + stage);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('a check on a local that runs on only one branch', async () => {
    const code = `${HANDLE}export function drop(names: string[], strict: boolean) {
  const stage = names[0];
  if (strict) { if (!/^[a-z_]+$/.test(stage)) throw new Error('bad stage'); }
  return connection.execute('DROP STAGE ' + stage);
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('a checked field another method sets unchecked', async () => {
    const code = `${HANDLE}export class Store {
  constructor(private stage: string) { if (!/^[A-Z_]+$/.test(stage)) throw new Error('bad stage'); }
  rename(stage: string) { this.stage = stage; }
  ensure() { return connection.execute('CREATE STAGE IF NOT EXISTS ' + this.stage); }
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });

  it('a public field anyone can set', async () => {
    const code = `${HANDLE}export class Store {
  stage: string;
  constructor(stage: string) { if (!/^[A-Z_]+$/.test(stage)) throw new Error('bad stage'); this.stage = stage; }
  ensure() { return connection.execute('CREATE STAGE IF NOT EXISTS ' + this.stage); }
}
`;
    expect(await inj(code)).toBeGreaterThanOrEqual(1);
  });
});

describe('a package-level table of literal entries (card sql-injection-values-from-a-package-table-of-literals)', () => {
  const TABLES = `const TABLES = [{ name: 'orders', key: 'id' }, { name: 'invoices', key: 'id' }];\n`;

  it('a field of a range element of the table', async () => {
    const code = `${HANDLE}${TABLES}export async function counts() {
  for (const t of TABLES) {
    await connection.execute('SELECT count(*) FROM ' + t.name);
  }
}
`;
    expect(await inj(code)).toBe(0);
  });

  it('a parameter every caller fills from the table', async () => {
    const code = `${HANDLE}${TABLES}async function countOf(table: string) {
  return connection.execute(\`SELECT count(*) FROM \${table}\`);
}
export async function counts() {
  for (const t of TABLES) await countOf(t.name);
}
`;
    expect(await inj(code)).toBe(0);
  });

  it('an element by index, and a pushed literal, stay clean', async () => {
    const code = `${HANDLE}${TABLES}TABLES.push({ name: 'refunds', key: 'id' });
export async function first() {
  return connection.execute('SELECT count(*) FROM ' + TABLES[0].name);
}
`;
    expect(await inj(code)).toBe(0);
  });

  it('a table something pushes a caller\'s value onto still fires', async () => {
    const code = `${HANDLE}${TABLES}export function register(name: string) { TABLES.push({ name, key: 'id' }); }
export async function counts() {
  for (const t of TABLES) await connection.execute('SELECT count(*) FROM ' + t.name);
}
`;
    expect(await inj(code)).toBe(1);
  });

  it('a table entry overwritten with a caller\'s value still fires', async () => {
    const code = `${HANDLE}${TABLES}export function rename(name: string) { TABLES[0].name = name; }
export async function counts() {
  for (const t of TABLES) await connection.execute('SELECT count(*) FROM ' + t.name);
}
`;
    expect(await inj(code)).toBe(1);
  });

  it('a loop element written through in the loop body still fires', async () => {
    const code = `${HANDLE}${TABLES}export async function counts(prefix: string) {
  for (const t of TABLES) {
    t.name = prefix + t.name;
    await connection.execute('SELECT count(*) FROM ' + t.name);
  }
}
`;
    expect(await inj(code)).toBe(1);
  });

  it('a field of a request object still fires', async () => {
    const code = `${HANDLE}export async function q(req: { body: { name: string } }) {
  return connection.execute('SELECT count(*) FROM ' + req.body.name);
}
`;
    expect(await inj(code)).toBe(1);
  });
});
