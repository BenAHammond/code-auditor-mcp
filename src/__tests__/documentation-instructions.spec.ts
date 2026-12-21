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

/** The messages of every finding of `ruleId` for `path`, keyed by symbol. */
async function messagesBySymbol(path: string, content: string, ruleId: string): Promise<Map<string, string>> {
  const findings: Finding[] = await runDocumentationSlice([{ path, content }], { exemptPatterns: [], docsMinLines: 1 });
  return new Map(findings.filter((f) => f.ruleId === ruleId).map((f) => [f.symbol ?? '', f.message]));
}

describe('a comment shared by a run of values', () => {
  const TS_RUN = [
    '/** Why an item was left out. */',
    "export const SKIP_EMPTY = 'empty';",
    "export const SKIP_DUPLICATE = 'duplicate';",
    "export const SKIP_STALE = 'stale';",
    '',
  ].join('\n');

  it('TypeScript: later consts under one JSDoc are still reported, naming the JSDoc\'s const', async () => {
    const msgs = await messagesBySymbol('a.ts', TS_RUN, 'value-documentation');
    expect([...msgs.keys()].sort()).toEqual(['SKIP_DUPLICATE', 'SKIP_STALE']);
    for (const msg of msgs.values()) {
      expect(msg).toContain('It sits directly under `SKIP_EMPTY` with no JSDoc of its own');
      expect(msg).toContain('attach the JSDoc above `SKIP_EMPTY` to `SKIP_EMPTY` only');
      expect(msg).toContain('Give it a JSDoc block of its own; if that JSDoc describes the whole group, export the values as one documented object instead.');
      expect(msg).not.toContain(JSDOC);
    }
  });

  it('TypeScript: a blank line breaks the run, so the const gets the ordinary message', async () => {
    const src = '/** Why an item was left out. */\nexport const SKIP_EMPTY = \'empty\';\n\nexport const SKIP_STALE = \'stale\';\n';
    const msg = (await messagesBySymbol('a.ts', src, 'value-documentation')).get('SKIP_STALE');
    expect(msg).toContain(JSDOC);
    expect(msg).not.toContain('SKIP_EMPTY');
  });

  it('Go: a comment above adjacent specs that names a later one says where the comment attaches', async () => {
    const src = '// Package svc does things.\npackage svc\n\nimport "errors"\n\nvar (\n\t// ErrFull and ErrClosed are returned by Send.\n\tErrFull = errors.New("full")\n\tErrClosed = errors.New("closed")\n)\n';
    const msg = await message('svc/a.go', src, 'value-documentation');
    expect(msg).toContain("'ErrClosed'");
    expect(msg).toContain('The comment above `ErrFull` names it, but go doc and linters attach a comment only to the spec directly below it.');
    expect(msg).toContain('`// ErrClosed …`, or move the comment above the `var (` line');
  });

  it('Go: a comment that does not name the later spec leaves it the ordinary message', async () => {
    const src = '// Package svc does things.\npackage svc\n\nimport "errors"\n\nvar (\n\t// ErrFull is returned when the queue is full.\n\tErrFull = errors.New("full")\n\tErrClosed = errors.New("closed")\n)\n';
    const msg = await message('svc/a.go', src, 'value-documentation');
    expect(msg).toContain("'ErrClosed'");
    expect(msg).not.toContain('The comment above `ErrFull`');
    expect(msg).toContain('Add a comment above the `var (` block saying what the group is');
  });
});
