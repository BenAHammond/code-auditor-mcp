/**
 * Spec 68 §3.2 — the migrated `file-documentation` rule, asserted directly.
 *
 * The parity spec this replaces (`spec68-file-documentation-parity.spec.ts`) ran
 * the legacy `UniversalDocumentationAnalyzer` as the "expected" side and
 * `runFileHeadersSlice` as the "actual" side. When the legacy analyzer was
 * deleted (§15), the expected side vanished with it. The behavior it pinned
 * moved into `phase/rules/fileDocumentation.ts`; this spec re-pins it against
 * the live slice, asserting the header classification (absent / `@fileoverview`
 * / license block / `@module`), the `headerSkipGlobs` index skip, and the
 * off-by-default `fileHeaders` gate.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { runFileHeadersSlice } from '../phase/runner.js';
import { fileDocumentationRules } from '../phase/rules/fileDocumentation.js';
import type { Finding } from '../phase/types.js';

/** A one-line module with no leading comment. */
const BARE_EXPORT = 'export const x = 1;\n';
/** A Go file of package store with one undocumented function. */
const STORE_FUNC_A = 'package store\n\nfunc A() {}\n';
/** A Go file that is only package store's clause. */
const STORE_PACKAGE_ONLY = 'package store\n';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const adapter = LanguageRegistry.getInstance().getAdapterForFile('parity.ts');
  if (!adapter) throw new Error('TypeScript adapter not registered');
}, 30_000);

const of = (findings: Finding[], ruleId: string): Finding[] =>
  findings.filter((f) => f.ruleId === ruleId);

async function run(source: string, path = 'parity.ts'): Promise<Finding[]> {
  return runFileHeadersSlice([{ path, content: source }], {
    exemptPatterns: [],
    fileHeaders: true,
  });
}

describe('Spec 68 file-documentation rule (live phase slice)', () => {
  it('registers exactly the one file-documentation rule', () => {
    expect(fileDocumentationRules.map((r) => r.id)).toEqual(['file-documentation']);
  });

  it('a valid @fileoverview header fires nothing', async () => {
    const fs = await run('/**\n * @fileoverview Parses and validates the audit configuration.\n */\nexport const x = 1;\n');
    expect(of(fs, 'file-documentation')).toHaveLength(0);
  });

  it('a file with no leading comment fires', async () => {
    const fs = await run(BARE_EXPORT);
    const rule = of(fs, 'file-documentation');
    expect(rule.length).toBeGreaterThan(0);
    for (const f of rule) {
      expect(f.severity).toBe('high');
      expect(f.file).toBe('parity.ts');
    }
  });

  it('a file finding gives the comment to add and the dismiss path', async () => {
    const [f] = of(await run(BARE_EXPORT), 'file-documentation');
    expect(f.suggestion).toContain('/** <what this module provides and when to use it>. */');
    expect(f.suggestion).toContain('code-audit dismiss <fingerprint> --reason');
  });

  it('a license-only leading comment is not a header and fires', async () => {
    const fs = await run('/* Copyright 2026 Example Corp. All rights reserved. */\nexport const x = 1;\n');
    expect(of(fs, 'file-documentation').length).toBeGreaterThan(0);
  });

  it('a @module header fires nothing', async () => {
    const fs = await run('/**\n * @module widgets\n */\nexport function widget() {\n  return 1;\n}\n');
    expect(of(fs, 'file-documentation')).toHaveLength(0);
  });

  it('headerSkipGlobs skips an index file before the header check', async () => {
    // `**/index.{ts,tsx,js}` is in the default headerSkipGlobs; a headerless
    // index file must fire nothing.
    const fs = await run(BARE_EXPORT, 'src/index.ts');
    expect(of(fs, 'file-documentation')).toHaveLength(0);
  });

  it('the fileHeaders gate is OFF by default for TypeScript', async () => {
    const fs = await runFileHeadersSlice([{ path: 'parity.ts', content: BARE_EXPORT }], {
      exemptPatterns: [],
    });
    expect(of(fs, 'file-documentation')).toHaveLength(0);
  });
});

describe('file-documentation in Go is judged per package', () => {
  const go = (files: Record<string, string>) =>
    runFileHeadersSlice(Object.entries(files).map(([path, content]) => ({ path, content })), {
      exemptPatterns: [],
      fileHeaders: true,
    });

  it('reports a package whose files carry no package comment, once, at its first file', async () => {
    const found = await go({
      '/r/store/b.go': 'package store\n\nfunc B() {}\n',
      '/r/store/a.go': '// a.go holds A.\npackage store\n\nfunc A() {}\n',
    });
    expect(found.map((f) => [f.file, f.message])).toEqual([
      ['/r/store/a.go', "Package 'store' has no package comment (// Package store …) in any of its files"],
    ]);
  });

  it('a package finding gives the comment to add and the dismiss path', async () => {
    const [f] = await go({ '/r/store/a.go': 'package store\n\nfunc A() {}\n' });
    expect(f.suggestion).toMatch(/^Add \/\/ Package store …, in one of its files/);
    expect(f.suggestion).toContain('code-audit dismiss <fingerprint> --reason');
  });

  it('treats one package comment as documenting every file of the package', async () => {
    const found = await go({
      '/r/store/doc.go': '// Package store persists widgets.\npackage store\n',
      '/r/store/a.go': STORE_FUNC_A,
    });
    expect(found).toEqual([]);
  });

  it('ignores _test.go files when choosing and judging', async () => {
    const found = await go({ '/r/store/a_test.go': STORE_PACKAGE_ONLY });
    expect(found).toEqual([]);
  });
});

describe('file-documentation defaults per language (fileHeaders unset)', () => {
  const audit = (files: Record<string, string>, extra: Record<string, unknown> = {}) =>
    runFileHeadersSlice(Object.entries(files).map(([path, content]) => ({ path, content })), {
      exemptPatterns: [],
      ...extra,
    });

  it('undocumented package: a Go package with no package comment is reported once, at its first non-test file', async () => {
    const found = await audit({
      '/r/store/b.go': 'package store\n\nfunc B() {}\n',
      '/r/store/a.go': STORE_FUNC_A,
      '/r/store/a_test.go': STORE_PACKAGE_ONLY,
    });
    expect(found.map((f) => f.file)).toEqual(['/r/store/a.go']);
  });

  it('documented package: one `// Package name` comment documents every file', async () => {
    const found = await audit({
      '/r/store/doc.go': '// Package store persists widgets.\npackage store\n',
      '/r/store/a.go': STORE_FUNC_A,
    });
    expect(found).toEqual([]);
  });

  it('TypeScript unchanged: a .ts file with no @fileoverview header is not reported', async () => {
    expect(await audit({ '/r/src/util.ts': BARE_EXPORT })).toEqual([]);
  });

  it('an explicit fileHeaders: false switches Go off too', async () => {
    expect(await audit({ '/r/store/a.go': STORE_PACKAGE_ONLY }, { fileHeaders: false })).toEqual([]);
  });

  it('an explicit fileHeaders: true switches TypeScript on', async () => {
    expect((await audit({ '/r/src/util.ts': BARE_EXPORT }, { fileHeaders: true })).length).toBe(1);
  });
});
