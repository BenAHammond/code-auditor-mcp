/**
 * Card `a-concatenation-of-literal-sql-at-a-handle-call-is-read`. SQL passed
 * to a handle call as a `+` concatenation is read as its joined text when every
 * operand is statically known (a string/template literal, or a local constant
 * bound to one): its tables feed the lifecycle rules, and the chained
 * `.bind(x)` carries no SQL. An operand the auditor cannot read (`clause`, a
 * parameter) makes the prepare call an unresolved-query naming the argument.
 * Before, the prepare call was neither parsed nor reported, and the bind value
 * `x` was reported as unresolved SQL instead (recall-protocol
 * src/pages/api/account/nickname.ts:51/:58, `candidate`).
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
    name: 'concatenated-sql-fixture',
    version: '1.0.0',
    type: 'module',
    devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
  }),
  'src/literal.ts': [
    `export async function f(db: D1Database, x: string) {`,
    `  await db.prepare("SELECT a FROM alpha " + "UNION ALL SELECT a FROM beta").bind(x).all();`,
    `}`,
    ``,
  ].join('\n'),
  'src/constant.ts': [
    `const TAIL = "UNION ALL SELECT a FROM delta";`,
    `export async function h(db: D1Database, x: string) {`,
    `  await db.prepare("SELECT a FROM epsilon " + TAIL).bind(x).all();`,
    `}`,
    ``,
  ].join('\n'),
  'src/unreadable.ts': [
    `export async function g(db: D1Database, clause: string, x: string) {`,
    `  await db.prepare("SELECT a FROM gamma WHERE " + clause).bind(x).all();`,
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
  const tmp = await mkdtemp(join(tmpdir(), 'ca-concat-sql-'));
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

describe('Concatenation of literal SQL', () => {
  it('tables alpha and beta are both recorded as read', () => {
    expect(readNeverWritten).toEqual(expect.arrayContaining(['alpha', 'beta']));
  });

  it('no unresolved-query names the call or the bind value x', () => {
    expect(unresolved.filter((d) => d.file === 'src/literal.ts')).toEqual([]);
  });

  it('an operand that is a local constant bound to a literal is read as its text', () => {
    expect(readNeverWritten).toEqual(expect.arrayContaining(['delta', 'epsilon']));
    expect(unresolved.filter((d) => d.file === 'src/constant.ts')).toEqual([]);
  });
});

describe('Concatenation with an unreadable operand', () => {
  it('one unresolved-query names the prepare call, and none names x', () => {
    expect(unresolved.filter((d) => d.file === 'src/unreadable.ts')).toEqual([
      { file: 'src/unreadable.ts', line: PREPARE_LINE, identifier: '"SELECT a FROM gamma WHERE " + clause' },
    ]);
  });

  // The statement stays unresolved (above), but its literal part still reads
  // gamma: whatever the operand adds, the SELECT asks for gamma's rows. Nothing
  // writes gamma, so it is read but never written.
  it('its literal operand still reads the table it names', () => {
    expect(readNeverWritten).toContain('gamma');
  });
});
