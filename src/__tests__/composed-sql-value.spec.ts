/**
 * Card `a-constant-bound-to-a-concatenation-of-literal-sql-is-read`. SQL held
 * in a constant bound to a `+` concatenation, or composed of a conditional and a
 * concatenation in either nesting, is read as every statically known text it may
 * hold — by one reader over the VALUE NODE, for the constant path and the inline
 * argument alike. Before, the constant path unquoted the initializer TEXT (so
 * `"a " + clause + " b"` was silently read as one literal, and a mixed-quote or
 * constant-operand chain was reported unresolved), and a conditional inside a
 * concatenation (or a concatenation inside a conditional branch) was reported as
 * unresolved-query. An unreadable leaf anywhere still reports the whole argument.
 *
 * The `describe` blocks are the card's two criteria, by name, plus the
 * unreadable-leaf and combination-cap boundaries. A file whose DB access is
 * partly unreadable withholds its lifecycle claims, so each unreadable case sits
 * in its own file.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { createAuditRunner } from '../auditRunner.js';

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'composed-sql-fixture',
    version: '1.0.0',
    type: 'module',
    devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
  }),
  // Criterion 1, verbatim.
  'src/constant.ts': [
    `export async function f(db: D1Database, x: string) {`,
    `  const s = "SELECT a FROM alpha " + "UNION ALL SELECT a FROM beta";`,
    `  await db.prepare(s).bind(x).all();`,
    `}`,
    ``,
  ].join('\n'),
  // Criterion 1, the shapes the initializer-text read could not reach: mixed
  // quotes, and a constant operand.
  'src/constant-mixed.ts': [
    `const TAIL = "UNION ALL SELECT a FROM delta";`,
    `export async function f(db: D1Database, x: string) {`,
    `  const s = 'SELECT a FROM epsilon ' + "UNION ALL SELECT a FROM zeta";`,
    `  const t = "SELECT a FROM eta " + TAIL;`,
    `  await db.prepare(s).bind(x).all();`,
    `  await db.prepare(t).bind(x).all();`,
    `}`,
    ``,
  ].join('\n'),
  // Criterion 2, verbatim.
  'src/conditional-in-concat.ts': [
    `export async function g(db: D1Database, c: boolean, x: string) {`,
    `  await db.prepare("SELECT a FROM gamma " + (c ? "WHERE b = ?" : "WHERE d = ?")).bind(x).all();`,
    `}`,
    ``,
  ].join('\n'),
  // The other nesting: a concatenation inside a conditional branch, inline and
  // held in a constant.
  'src/concat-in-conditional.ts': [
    `export async function h(db: D1Database, c: boolean, x: string) {`,
    `  await db.prepare(c ? "SELECT a FROM theta " + "WHERE x = ?" : "SELECT a FROM iota").bind(x).all();`,
    `  const q = "SELECT a FROM kappa " + (c ? "WHERE x = ?" : "") + " LIMIT 1";`,
    `  await db.prepare(q).bind(x).all();`,
    `}`,
    ``,
  ].join('\n'),
  // An unreadable leaf inside the constant's concatenation: reported, not read.
  'src/unreadable-constant.ts': [
    `export async function u(db: D1Database, clause: string, x: string) {`,
    `  const s = "SELECT a FROM lambda " + clause + " LIMIT 1";`,
    `  await db.prepare(s).bind(x).all();`,
    `}`,
    ``,
  ].join('\n'),
  // An unreadable leaf inside a conditional inside a concatenation.
  'src/unreadable-branch.ts': [
    `export async function v(db: D1Database, c: boolean, clause: string, x: string) {`,
    `  await db.prepare("SELECT a FROM mu " + (c ? "WHERE b = ?" : clause)).bind(x).all();`,
    `}`,
    ``,
  ].join('\n'),
  // 2^6 = 64 combinations: past the cap, reported with the reason.
  'src/too-many.ts': [
    `export async function w(db: D1Database, a: boolean, x: string) {`,
    `  await db.prepare("SELECT a FROM nu" + (a ? " /*1*/" : "") + (a ? " /*2*/" : "") + (a ? " /*3*/" : "") + (a ? " /*4*/" : "") + (a ? " /*5*/" : "") + (a ? " /*6*/" : "")).bind(x).all();`,
    `}`,
    ``,
  ].join('\n'),
};

let unresolved: { file: string; line: number; identifier: string; reason?: string; message: string }[] = [];
let readNeverWritten: string[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const tmp = await mkdtemp(join(tmpdir(), 'ca-composed-sql-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false } as any).run();
    unresolved = (((result.metadata as any)?.diagnostics ?? []) as any[])
      .filter((d) => d.kind === 'unresolved-query' && typeof d.file === 'string')
      .map((d) => ({
        file: (d.file as string).slice(tmp.length + 1),
        line: d.line as number,
        identifier: d.details?.identifier as string,
        ...(d.details?.reason ? { reason: d.details.reason as string } : {}),
        message: d.message as string,
      }));
    const violations = Object.values((result as any).analyzerResults ?? {}).flatMap((r: any) => r.violations ?? []);
    readNeverWritten = [
      ...new Set(
        violations
          .filter((v: any) => typeof v.rule === 'string' && /read-never-written/.test(v.rule))
          .map((v: any) => String(v.message).match(/Table '([^']+)'/)?.[1] ?? ''),
      ),
    ].sort();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

const unresolvedIn = (file: string) => unresolved.filter((d) => d.file === file).map(({ file: f, line, identifier, reason }) => ({ file: f, line, identifier, ...(reason ? { reason } : {}) }));

describe('Constant bound to a concatenation', () => {
  it('tables alpha and beta are recorded as read', () => {
    expect(readNeverWritten).toEqual(expect.arrayContaining(['alpha', 'beta']));
  });

  it('no unresolved-query names s or x', () => {
    expect(unresolvedIn('src/constant.ts')).toEqual([]);
  });

  it('a mixed-quote chain and a chain with a constant operand are read from the value node', () => {
    expect(readNeverWritten).toEqual(expect.arrayContaining(['delta', 'epsilon', 'eta', 'zeta']));
    expect(unresolvedIn('src/constant-mixed.ts')).toEqual([]);
  });
});

describe('Conditional inside a concatenation', () => {
  it('table gamma is recorded as read', () => {
    expect(readNeverWritten).toContain('gamma');
  });

  it('no unresolved-query names the call or x', () => {
    expect(unresolvedIn('src/conditional-in-concat.ts')).toEqual([]);
  });

  it('a concatenation inside a conditional branch, inline or in a constant, is read as every combination', () => {
    expect(readNeverWritten).toEqual(expect.arrayContaining(['iota', 'kappa', 'theta']));
    expect(unresolvedIn('src/concat-in-conditional.ts')).toEqual([]);
  });
});

describe('An unreadable leaf anywhere reports the whole argument', () => {
  it('a constant whose concatenation has an unreadable operand is an unresolved-query naming the constant, not a silent literal', () => {
    expect(unresolvedIn('src/unreadable-constant.ts')).toEqual([{ file: 'src/unreadable-constant.ts', line: 3, identifier: 's' }]);
    expect(readNeverWritten).not.toContain('lambda');
  });

  it('an unreadable branch of a conditional inside a concatenation reports the whole argument', () => {
    expect(unresolvedIn('src/unreadable-branch.ts')).toEqual([
      { file: 'src/unreadable-branch.ts', line: 2, identifier: '"SELECT a FROM mu " + (c ? "WHERE b = ?" : clause)' },
    ]);
    expect(readNeverWritten).not.toContain('mu');
  });
});

describe('More combinations than the reader enumerates', () => {
  it('is an unresolved-query carrying the reason, never a silently truncated read', () => {
    const [d] = unresolved.filter((u) => u.file === 'src/too-many.ts');
    expect(d).toMatchObject({ line: 2, reason: 'more than 32 statically known SQL texts' });
    expect(d.message).toContain('(more than 32 statically known SQL texts)');
    expect(readNeverWritten).not.toContain('nu');
  });
});
