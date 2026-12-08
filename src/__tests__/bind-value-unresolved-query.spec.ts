/**
 * Card `a-bind-value-is-not-an-unresolved-query`. A call on a prepared statement
 * (`db.prepare("<SQL>").bind(at, runner)`) carries no SQL of its own: the
 * statement's SQL is the argument of the call it is chained on, and its own
 * arguments are bind parameters. The decision is chain shape — a call in the
 * receiver chain holds the SQL argument — not a list of bind/execute method names.
 * The literal SQL is still parsed and its tables still feed the lifecycle rules.
 * `db.prepare(sql).bind(x)` with an unresolvable `sql` is still reported, naming
 * `sql` (the statement's one SQL position), not `x`.
 *
 * The two `describe` blocks are the card's two criteria, by name.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { createAuditRunner } from '../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'bind-value-fixture',
    version: '1.0.0',
    type: 'module',
    devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
  }),
  'src/store.ts': [
    `export async function touch(db: D1Database, at: number, runner: string) {`,
    `  await db.prepare("UPDATE handlers SET last_seen_at = ? WHERE name = ?").bind(at, runner).run();`,
    `}`,
    `export async function lookup(db: D1Database, named: string, col: string) {`,
    `  return db.prepare("SELECT project FROM tasks WHERE name = ? LIMIT 1").bind(named).first(col);`,
    `}`,
    `export async function raw(db: D1Database, parts: string[], x: string) {`,
    `  const sql = parts.join(" "); return db.prepare(sql).bind(x).all();`,
    `}`,
    ``,
  ].join('\n'),
};

/** Lines in src/store.ts. */
const BIND_LINE = 2;
const BIND_FIRST_LINE = 5;
const UNRESOLVED_PREPARE_LINE = 8;

let unresolved: { line: number; identifier: string }[] = [];
let lifecycle: string[] = [];

beforeAll(async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ca-bind-value-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false } as any).run();
    const diagnostics = ((result.metadata as any)?.diagnostics ?? []) as any[];
    unresolved = diagnostics
      .filter((d) => d.kind === 'unresolved-query' && typeof d.file === 'string' && d.file.endsWith('src/store.ts'))
      .map((d) => ({ line: d.line as number, identifier: d.details?.identifier as string }))
      .sort((a, b) => a.line - b.line || a.identifier.localeCompare(b.identifier));
    const violations = Object.values((result as any).analyzerResults ?? {}).flatMap((r: any) => r.violations ?? []);
    lifecycle = violations
      .filter((v: any) => typeof v.rule === 'string' && /read-never-written|written-never-read/.test(v.rule))
      .map((v: any) => `${v.rule}:${String(v.message).match(/Table '([^']+)'/)?.[1]}`)
      .sort();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

describe('Bind value on a parsed statement', () => {
  it('no unresolved-query names db.prepare("UPDATE …").bind(at, runner)', () => {
    expect(unresolved.map((d) => d.line)).not.toContain(BIND_LINE);
  });

  it('a call further down the chain (.bind(named).first(col)) is not reported either', () => {
    expect(unresolved.map((d) => d.line)).not.toContain(BIND_FIRST_LINE);
  });

  it('the literal SQL is still parsed: its tables feed the lifecycle rules', () => {
    expect(lifecycle).toEqual(['cross-domain/read-never-written:tasks', 'cross-domain/written-never-read:handlers']);
  });
});

describe('Unresolvable prepare SQL still reported', () => {
  it('db.prepare(sql).bind(x) is reported once, naming sql — not the bind value x', () => {
    expect(unresolved).toEqual([{ line: UNRESOLVED_PREPARE_LINE, identifier: 'sql' }]);
  });
});
