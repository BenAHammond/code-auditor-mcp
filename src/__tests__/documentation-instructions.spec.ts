/**
 * A documentation finding for a symbol with no doc comment tells the reader
 * what to write, in its language's form: a JSDoc block for TypeScript, a
 * comment opening with the name for Go. A plain `//` comment above a
 * TypeScript declaration is named as present and to be converted, never as
 * missing. In-memory sources through the live documentation slice.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runDocumentationSlice } from '../phase/runner.js';
import type { Finding } from '../phase/types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** The message of the one finding of `ruleId` for `path`. */
async function message(path: string, content: string, ruleId: string): Promise<string> {
  const findings: Finding[] = await runDocumentationSlice([{ path, content }], { exemptPatterns: [], docsMinLines: 1 });
  const hits = findings.filter((f) => f.ruleId === ruleId);
  expect(hits).toHaveLength(1);
  return hits[0].message;
}

const JSDOC = 'Add a `/** … */` JSDoc block directly above it';
const CONVERT = 'A `//` comment sits directly above it';

describe('documentation findings say what to write', () => {
  it('TypeScript function, class and value with no comment: add a JSDoc block', async () => {
    expect(await message('a.ts', 'export function foo() {\n  return 1;\n}\n', 'function-documentation')).toContain(JSDOC);
    expect(await message('a.ts', 'export class Foo {}\n', 'class-documentation')).toContain(JSDOC);
    expect(await message('a.ts', 'export const LIMIT = 5;\n', 'value-documentation')).toContain(JSDOC);
  });

  it('a `//` comment directly above is named as present, to be turned into JSDoc', async () => {
    const msg = await message('a.ts', '// How many rows one page shows.\nexport const LIMIT = 5;\n', 'value-documentation');
    expect(msg).toContain(CONVERT);
    expect(msg).not.toContain(JSDOC);
    expect(await message('a.ts', '// Doubles x.\nexport function dbl(x: number) {\n  return x * 2;\n}\n', 'function-documentation')).toContain(CONVERT);
  });

  it('a `//` comment separated by a blank line, or a `///` directive, is not counted', async () => {
    expect(await message('a.ts', '// Unrelated note.\n\nexport const LIMIT = 5;\n', 'value-documentation')).toContain(JSDOC);
    expect(await message('a.ts', '/// <reference types="node" />\nexport const LIMIT = 5;\n', 'value-documentation')).toContain(JSDOC);
  });

  it('Go: a comment opening with the name', async () => {
    const msg = await message('svc/a.go', '// Package svc does things.\npackage svc\n\nfunc Run() {}\n', 'function-documentation');
    expect(msg).toContain('Add a comment directly above it that opens with its name, `// Run …`');
  });

  it('Go: a value in an uncommented `const (` block may be documented by the block or by itself', async () => {
    const msg = await message('svc/a.go', '// Package svc does things.\npackage svc\n\nconst (\n\tModeA = "a"\n\tModeB = "b"\n)\n', 'value-documentation');
    expect(msg).toContain('Add a comment above the `const (` block saying what the group is, or one directly above it that opens with its name, `// ModeA …`');
  });
});
