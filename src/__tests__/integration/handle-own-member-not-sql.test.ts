/**
 * Card `a-handle-passed-to-its-own-member-is-not-an-unresolved-query`. A member
 * call whose identifier argument is its own receiver root — `db.all.bind(db)`
 * (Function.prototype.bind on a handle method; recall-protocol
 * src/lib/thesis-engine.ts:414 and :514), or any `h.m(h)` — passes the handle,
 * not SQL. It is not reported as unresolved-query naming `db`. The wrapper
 * sink (`handleSinkParam`) already refused this shape; both now share
 * `isReceiverRootArgument`, which follows the member chain through each
 * language's groupings, awaits and type assertions.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';
import { createAuditRunner } from '../../auditRunner.js';

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'handle-own-member-fixture',
    version: '1.0.0',
    type: 'module',
    devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
  }),
  'src/bound.ts': [
    `declare function run(q: unknown): unknown;`,
    `export function f(db: D1Database) { return run(db.all.bind(db)); }`,
    ``,
  ].join('\n'),
  // Control: a different identifier in the same position (not a wrapper
  // parameter, so not a pass-through) is still SQL the auditor cannot read.
  'src/other.ts': [
    `export function g(db: D1Database, parts: string[]) {`,
    `  const q = parts.join(" ");`,
    `  return db.prepare(q).all();`,
    `}`,
    ``,
  ].join('\n'),
};

/** The fields of a run diagnostic this test reads. */
type Diagnostic = { kind?: string; file?: string; line?: number; details?: { identifier?: string } };

let unresolved: { file: string; line: number; identifier: string }[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const tmp = await mkdtemp(join(tmpdir(), 'ca-handle-own-member-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false }).run();
    const diagnostics = (result.metadata?.diagnostics ?? []) as Diagnostic[];
    unresolved = diagnostics
      .filter((d) => d.kind === 'unresolved-query' && typeof d.file === 'string')
      .map((d) => ({ file: (d.file as string).slice(tmp.length + 1), line: d.line ?? 0, identifier: d.details?.identifier ?? '' }));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

describe('Handle passed to its own member', () => {
  it('no unresolved-query names the `db.all.bind(db)` call', () => {
    expect(unresolved.filter((d) => d.file === 'src/bound.ts')).toEqual([]);
  });

  it('an identifier that is not the receiver root is still reported', () => {
    expect(unresolved.filter((d) => d.file === 'src/other.ts')).toEqual([
      { file: 'src/other.ts', line: 3, identifier: 'q' },
    ]);
  });
});
