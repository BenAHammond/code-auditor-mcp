/**
 * Card `a-conditional-sql-argument-to-a-handle-call-is-dropped-silently`. SQL
 * passed to a handle call as an inline conditional is read like a constant
 * bound to one (a-constant-bound-to-a-ternary-of-literal-sql-is-read): every
 * branch a literal, each is parsed and its tables feed the lifecycle rules; a
 * branch the auditor cannot read (`parts.join(" ")`) makes the call an
 * unresolved-query naming the argument. Before, the call was neither parsed
 * nor reported — the file read as if it issued no SQL.
 *
 * The `describe` blocks are the card's two criteria, by name. A file whose DB
 * access is partly unreadable withholds its lifecycle claims, so the unreadable
 * case sits in its own file.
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
    name: 'inline-conditional-sql-fixture',
    version: '1.0.0',
    type: 'module',
    devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
  }),
  'src/literal.ts': [
    `export async function f(db: D1Database, c: boolean) {`,
    `  await db.prepare(c ? "SELECT a FROM alpha" : "SELECT a FROM beta").all();`,
    `}`,
    ``,
  ].join('\n'),
  'src/unreadable.ts': [
    `export async function g(db: D1Database, c: boolean, parts: string[]) {`,
    `  await db.prepare(c ? "SELECT a FROM gamma" : parts.join(" ")).all();`,
    `}`,
    ``,
  ].join('\n'),
};
const PREPARE_LINE = 2;

let unresolved: { file: string; line: number; identifier: string }[] = [];
let readNeverWritten: string[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const tmp = await mkdtemp(join(tmpdir(), 'ca-inline-cond-sql-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false } as any).run();
    unresolved = (((result.metadata as any)?.diagnostics ?? []) as any[])
      .filter((d) => d.kind === 'unresolved-query' && typeof d.file === 'string')
      .map((d) => ({ file: (d.file as string).slice(tmp.length + 1), line: d.line as number, identifier: d.details?.identifier as string }));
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

describe('Inline conditional of literal SQL', () => {
  it('tables alpha and beta are both recorded as read', () => {
    expect(readNeverWritten).toEqual(expect.arrayContaining(['alpha', 'beta']));
  });

  it('no unresolved-query names the call', () => {
    expect(unresolved.filter((d) => d.file === 'src/literal.ts')).toEqual([]);
  });
});

describe('Inline conditional with an unreadable branch', () => {
  it('one unresolved-query names the call', () => {
    expect(unresolved.filter((d) => d.file === 'src/unreadable.ts')).toEqual([
      { file: 'src/unreadable.ts', line: PREPARE_LINE, identifier: 'c ? "SELECT a FROM gamma" : parts.join(" ")' },
    ]);
  });

  // The call stays unresolved (above), but its literal branch is a statement
  // that runs whenever c holds: gamma is read. Nothing writes gamma.
  it('its literal branch still reads the table it names', () => {
    expect(readNeverWritten).toContain('gamma');
  });
});
