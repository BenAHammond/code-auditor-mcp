/**
 * Card `a-map-field-and-durable-object-namespace-are-not-db-handles`. A receiver
 * whose declaration says it is not a DB handle is not credited as one by
 * name-keyed provenance:
 *
 * - `before.cards.get(name)` where `before: Board` and
 *   `interface Board { cards: Map<…> }` — the declared field type is a `Map`.
 *   Also when `before` is bound to `await readBoard()` and `readBoard` declares
 *   `Promise<Board>`, though `readBoard` is a DB wrapper.
 * - `room.get(room.idFromName(X))` where `room = env.BOARD` and
 *   `BOARD: DurableObjectNamespace`. `env.DB.prepare("SELECT …")` proves `env.DB`
 *   a handle; it does not prove `env.BOARD` one.
 *
 * Real D1 / better-sqlite3 sites with unresolvable SQL are still reported. The
 * two `describe` blocks named after the card's criteria run a real audit; the
 * third pins both producers in parity on the same shapes.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { createAuditRunner } from '../auditRunner.js';
import { provenanceCoversMemberPath } from '../core/provenance/rootClassification.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'false-handles-fixture',
    version: '1.0.0',
    type: 'module',
    dependencies: { 'better-sqlite3': '^11.0.0' },
    devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
  }),
  'src/types.ts': [
    `export interface Env {`,
    `  DB: D1Database;`,
    `  BOARD: DurableObjectNamespace;`,
    `}`,
    ``,
  ].join('\n'),
  'src/index.ts': [
    `import type { Env } from "./types";`,
    `export default {`,
    `  async fetch(request: Request, env: Env, sql: string, roomName: string): Promise<Response> {`,
    `    const named = new URL(request.url).searchParams.get("task") ?? "";`,
    `    await env.DB.prepare("SELECT project FROM tasks WHERE name = ? LIMIT 1").bind(named).first();`,
    `    await env.DB.prepare(sql).all();`,
    `    const room = env.BOARD;`,
    `    const roomStub = room.get(room.idFromName(roomName));`,
    `    return roomStub.fetch(request);`,
    `  },`,
    `};`,
    ``,
  ].join('\n'),
  'src/joints.ts': [
    `import Database from "better-sqlite3";`,
    `const db = new Database(":memory:");`,
    `interface Board {`,
    `  cards: Map<string, { name: string }>;`,
    `  notifications: string[];`,
    `}`,
    `async function readBoard(): Promise<Board> {`,
    `  const rows = db.prepare("SELECT name FROM tasks").all() as { name: string }[];`,
    `  return { cards: new Map(rows.map((r) => [r.name, r])), notifications: [] };`,
    `}`,
    `export async function flow(drawn: string) {`,
    `  const before = await readBoard();`,
    `  return before.cards.get(drawn);`,
    `}`,
    `export function stray(before: Board, name: string) {`,
    `  return before.cards.get(name);`,
    `}`,
    `export function raw(parts: string[]) {`,
    `  const sql = parts.join(" "); return db.prepare(sql).all();`,
    `}`,
    ``,
  ].join('\n'),
};

/** Lines in src/index.ts. */
const BIND_NAMED_LINE = 5;
const PREPARE_SQL_LINE = 6;
const ROOM_GET_LINE = 8;
/** Lines in src/joints.ts. */
const AWAITED_CARDS_GET_LINE = 13;
const PARAM_CARDS_GET_LINE = 16;
const RAW_PREPARE_LINE = 19;

let unresolved: { file: string; line: number; identifier: string }[] = [];

beforeAll(async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ca-false-handles-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false } as any).run();
    const diagnostics = ((result.metadata as any)?.diagnostics ?? []) as any[];
    unresolved = diagnostics
      .filter((d) => d.kind === 'unresolved-query' && typeof d.file === 'string')
      .map((d) => ({ file: (d.file as string).slice(tmp.length + 1), line: d.line as number, identifier: d.details?.identifier as string }))
      .sort((a, b) => (a.file + a.line).localeCompare(b.file + b.line));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

const linesIn = (file: string) => unresolved.filter((d) => d.file === file).map((d) => d.line);

describe('Map-typed field', () => {
  it('no unresolved-query names before.cards.get(name) on a `before: Board` parameter', () => {
    expect(linesIn('src/joints.ts')).not.toContain(PARAM_CARDS_GET_LINE);
  });

  it('no unresolved-query names before.cards.get(drawn) when before = await readBoard(): Promise<Board>', () => {
    expect(linesIn('src/joints.ts')).not.toContain(AWAITED_CARDS_GET_LINE);
  });

  it('db.prepare(sql) on the proven better-sqlite3 handle in the same file is still reported', () => {
    expect(unresolved.filter((d) => d.file === 'src/joints.ts')).toEqual([
      { file: 'src/joints.ts', line: RAW_PREPARE_LINE, identifier: 'sql' },
    ]);
  });
});

describe('Durable Object namespace', () => {
  it('no unresolved-query names room.get(room.idFromName(X)) where room = env.BOARD', () => {
    expect(linesIn('src/index.ts')).not.toContain(ROOM_GET_LINE);
  });

  it('the unresolved D1 site under env.DB is still reported', () => {
    // `.bind(named)` on a literal-SQL prepare is a bind value, not SQL (card
    // a-bind-value-is-not-an-unresolved-query): only `env.DB.prepare(sql)` is.
    expect(linesIn('src/index.ts')).toEqual([PREPARE_SQL_LINE]);
    expect(linesIn('src/index.ts')).not.toContain(BIND_NAMED_LINE);
  });
});

describe('a SQL-argument credit is scoped to the receiver it proved', () => {
  const scoped = { memberPaths: [['DB']] };
  it('covers env.DB and anything under it', () => {
    expect(provenanceCoversMemberPath(scoped, ['DB'])).toBe(true);
    expect(provenanceCoversMemberPath(scoped, ['DB', 'prepare'])).toBe(true);
  });
  it('does not cover a sibling member or the bare root', () => {
    expect(provenanceCoversMemberPath(scoped, ['BOARD'])).toBe(false);
    expect(provenanceCoversMemberPath(scoped, [])).toBe(false);
    expect(provenanceCoversMemberPath(scoped, undefined)).toBe(false);
  });
  it('an unscoped credit covers everything', () => {
    expect(provenanceCoversMemberPath({}, ['BOARD'])).toBe(true);
    expect(provenanceCoversMemberPath({}, undefined)).toBe(true);
  });
});
