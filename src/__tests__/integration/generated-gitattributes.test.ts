/**
 * A file the repository declares generated with `linguist-generated` in
 * `.gitattributes` is audited as context only: no finding is reported in it,
 * and the run's diagnostics name it as generated — the same as a file with
 * Go's `// Code generated … DO NOT EDIT.` header.
 *
 * Integration suite — runs the CLI in-process on a temporary project; git's
 * `check-attr` answers as it would for the project's `.gitattributes`.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { auditJson } from '../../../test/hermetic/cliAudit.js';
import { fakeGit } from '../../../test/hermetic/git.js';

/** Run `code-audit audit` on `cwd`, writing JSON to `out`; returns the exit code. */
async function audit(cwd: string, out: string): Promise<number> {
  const { exitCode } = await auditJson(cwd, out, { CODE_AUDITOR_DATA_DIR: path.join(cwd, '..', 'data') });
  return exitCode;
}

/** An undocumented eight-parameter function — fires parameter-count (and
 *  function-documentation) in its own file. */
const eightParams = (name: string) =>
  `export function ${name}(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number): number {\n  return a + b + c + d + e + f + g + h;\n}\n`;

describe('linguist-generated in .gitattributes', () => {
  let dir: string;
  let filesWithFindings: Set<string>;
  let invariantFiles: Set<string>;
  let generatedMessage: string;

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-gitattr-')));
    const proj = path.join(dir, 'proj');
    mkdirSync(path.join(proj, 'src'), { recursive: true });
    // git resolves .gitattributes: src/client.ts is linguist-generated, every other path unspecified.
    fakeGit(({ args, input }) => {
      if (!args.includes('check-attr')) return undefined;
      const paths = (input ?? '').split('\0').filter(Boolean);
      return paths.map((p) => `${p}\0linguist-generated\0${p === 'src/client.ts' ? 'set' : 'unspecified'}\0`).join('');
    });
    writeFileSync(path.join(proj, '.gitattributes'), 'src/client.ts linguist-generated\n');
    // An invariant fires in both files too: its findings are dropped from the generated one like any other.
    writeFileSync(path.join(proj, '.codeauditor.json'), JSON.stringify({ rules: [{ id: 'no-fs', kind: 'import-ban', severity: 'high', module: 'fs', message: 'no fs' }] }));
    writeFileSync(path.join(proj, 'src/client.ts'), `import { readFileSync } from 'fs';\nexport const raw = readFileSync;\n${eightParams('clientSum')}`);
    writeFileSync(path.join(proj, 'src/hand.ts'), `import { readFileSync } from 'fs';\nexport const raw = readFileSync;\n${eightParams('handSum')}`);
    const out = path.join(dir, 'out');
    expect([0, 2]).toContain(await audit(proj, out));
    const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
    filesWithFindings = new Set(
      Object.values(report.analyzerResults as Record<string, { violations?: Array<{ file: string }> }>)
        .flatMap((r) => r.violations ?? [])
        .map((v) => path.basename(v.file)),
    );
    invariantFiles = new Set(((report.analyzerResults.invariants?.violations ?? []) as Array<{ file: string }>).map((v) => path.basename(v.file)));
    const diagnostics = (report.metadata?.diagnostics ?? []) as Array<{ kind?: string; message: string }>;
    generatedMessage = diagnostics.find((d) => d.kind === 'generated-excluded')?.message ?? '';
  }, 180_000);

  afterAll(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('reports nothing in the declared-generated file', () => {
    expect(filesWithFindings.has('client.ts')).toBe(false);
  });

  it('still audits the same shape of hand-written file', () => {
    expect(filesWithFindings.has('hand.ts')).toBe(true);
  });

  // An invariant's finding names its file relative to the project; the generated list is absolute.
  it('reports no invariant finding in the generated file, and still does in the hand-written one', () => {
    expect([...invariantFiles]).toEqual(['hand.ts']);
  });

  it('names the file as generated', () => {
    expect(generatedMessage).toContain('src/client.ts');
    expect(generatedMessage).toContain('linguist-generated');
  });
});
