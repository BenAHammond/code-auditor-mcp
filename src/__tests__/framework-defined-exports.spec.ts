/**
 * Card `value-documentation-reports-framework-defined-exports`. An export whose
 * name and meaning a framework defines (Next's `onRequestError` in
 * instrumentation.ts, a page's `dynamic`) is documented by the framework, so
 * value-documentation does not report it. An ordinary export beside it still is,
 * and so is the same name in a package that does not depend on the framework.
 *
 * The first two `describe` blocks are the card's criteria, by name.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { createAuditRunner } from '../auditRunner.js';
import table from '../phase/framework-exports.json' with { type: 'json' };

const pkg = (name: string, deps: Record<string, string>): string =>
  JSON.stringify({ name, version: '1.0.0', type: 'module', dependencies: deps });

const FILES: Record<string, string> = {
  // A monorepo: only apps/web depends on Next.
  'package.json': pkg('root', {}),
  'apps/web/package.json': pkg('web', { next: '^15.0.0' }),
  'apps/web/src/instrumentation.ts': [
    `declare const capture: (e: unknown) => void;`,
    `export const onRequestError = capture;`,
    `export const SAMPLE_RATE = 0.1;`,
    ``,
  ].join('\n'),
  // A package that does not depend on Next.
  'packages/lib/package.json': pkg('lib', {}),
  'packages/lib/src/instrumentation.ts': [`export const onRequestError = 1;`, ``].join('\n'),
};

let undocumented: string[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const tmp = await mkdtemp(join(tmpdir(), 'ca-framework-exports-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false } as any).run();
    undocumented = Object.values((result as any).analyzerResults ?? {})
      .flatMap((r: any) => r.violations ?? [])
      .filter((v: any) => v.rule === 'value-documentation')
      .map((v: any) => `${String(v.file).slice(tmp.length + 1)}:${/'([^']+)'/.exec(v.message)?.[1]}`)
      .sort();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

describe('framework export', () => {
  it('onRequestError in a Next app\'s instrumentation.ts is not reported', () => {
    expect(undocumented).not.toContain('apps/web/src/instrumentation.ts:onRequestError');
  });
});

describe('ordinary export beside it', () => {
  it('SAMPLE_RATE in the same file is reported', () => {
    expect(undocumented).toContain('apps/web/src/instrumentation.ts:SAMPLE_RATE');
  });
});

describe('the framework must load the file', () => {
  it('a package that does not depend on Next gets no framework exemption', () => {
    expect(undocumented).toContain('packages/lib/src/instrumentation.ts:onRequestError');
  });
});

describe('framework-exports.json is Next\'s word', () => {
  // The table is generated (scripts/generate-framework-exports.mjs). When the
  // version it came from is installed (NEXT_PACKAGE_DIR, or resolvable from
  // here), regenerating must reproduce it byte for byte.
  const source = (table as { next: { source: string } }).next.source;
  const dir = process.env.NEXT_PACKAGE_DIR ?? (() => {
    try {
      return join(createRequire(import.meta.url).resolve('next/package.json'), '..');
    } catch {
      return null;
    }
  })();
  const installed = dir && existsSync(join(dir, 'package.json'))
    ? `next@${JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version}`
    : null;

  it.skipIf(installed !== source)(`regenerating from ${source} reproduces the table`, async () => {
    const out = join(await mkdtemp(join(tmpdir(), 'ca-fx-')), 'framework-exports.json');
    execFileSync('node', ['scripts/generate-framework-exports.mjs', dir as string, out]);
    expect(readFileSync(out, 'utf8')).toBe(readFileSync('src/phase/framework-exports.json', 'utf8'));
  });
});
