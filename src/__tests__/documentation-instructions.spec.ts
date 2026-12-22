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
import { fingerprint, buildFingerprintInput } from '../fingerprint.js';
import type { Violation } from '../types.js';
import { phaseFindingToViolation } from '../auditRunner.js';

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

/** Every finding of `ruleId` for `path`. */
async function all(path: string, content: string, ruleId: string): Promise<Finding[]> {
  const findings: Finding[] = await runDocumentationSlice([{ path, content }], { exemptPatterns: [], docsMinLines: 1 });
  return findings.filter((f) => f.ruleId === ruleId);
}

describe('parameter and return tags', () => {
  const THREE = '/** Moves an item between lists. */\nexport function move(item: string, from: string[], to: string[]): void {\n  to.push(item);\n}\n';

  it('a function with three untagged parameters gets one finding naming all three, with the tag for each', async () => {
    const hits = await all('a.ts', THREE, 'parameter-documentation');
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toContain("missing documentation for parameters 'item', 'from', 'to'");
    expect(hits[0].message).toContain('Add `@param item - …`, `@param from - …`, `@param to - …` to its JSDoc block: what each is for');
  });

  it('a parameter the prose mentions is still reported, and the message asks to move that explanation into its tag', async () => {
    const src = '/**\n * Saves the account. The server refuses if it changed after expectedUpdatedAt was read.\n */\nexport function save(expectedUpdatedAt: string): void {\n  void expectedUpdatedAt;\n}\n';
    const hits = await all('a.ts', src, 'parameter-documentation');
    expect(hits).toHaveLength(1);
    expect(hits[0].message).toContain("parameter 'expectedUpdatedAt'");
    expect(hits[0].message).toContain('Its prose already names `expectedUpdatedAt`: if it explains it there, move that explanation into the tag rather than writing a second one.');
    expect(hits[0].message).not.toContain('what it is for');
    const ticked = (await all('a.ts', src.replace('after expectedUpdatedAt was', 'after `expectedUpdatedAt` was'), 'parameter-documentation'))[0];
    expect(ticked.message).toContain('Its prose already names `expectedUpdatedAt`');
  });

  it('a plain-word parameter name in prose is not taken as a mention', async () => {
    const src = '/** Filter navigation items by user role. */\nexport function filterByRole(items: string[], role: string): string[] {\n  return items.filter((i) => i === role);\n}\n';
    const msg = (await all('a.ts', src, 'parameter-documentation'))[0].message;
    expect(msg).toContain(': what each is for and any value it must not take.');
    expect(msg).not.toContain('already names');
  });

  it('an annotated return with no @returns gets the tag to add, naming the return type', async () => {
    const src = '/** The pill tooltip. */\nexport function meaning(code: string): string | undefined {\n  return code;\n}\n';
    const msg = (await all('a.ts', src, 'return-documentation'))[0]?.message;
    expect(msg).toContain('Add `@returns …` to its JSDoc block: what the `string | undefined` it returns holds');
    const prose = '/** Returns the pill tooltip, or undefined. */\nexport function meaning(code: string): string | undefined {\n  return code;\n}\n';
    expect((await all('a.ts', prose, 'return-documentation'))[0]?.message).toContain('turn that sentence into an `@returns …` tag');
  });

  it('a function annotated Promise<void> gets no return finding', async () => {
    const src = '/** Saves the draft. */\nexport async function save(id: string): Promise<void> {\n  await Promise.resolve(id);\n}\n';
    expect(await all('a.ts', src, 'return-documentation')).toHaveLength(0);
    const value = src.replace('Promise<void>', 'Promise<number>').replace('await Promise.resolve(id);', 'return id.length;');
    expect(await all('a.ts', value, 'return-documentation')).toHaveLength(1);
  });

  it('the merged finding has the fingerprint each per-parameter finding had', async () => {
    const [merged] = await all('a.ts', THREE, 'parameter-documentation');
    const asViolation = (message: string): Violation => ({ analyzer: 'documentation', rule: 'parameter-documentation', file: 'a.ts', line: merged.line, severity: 'high', message, symbol: merged.symbol } as Violation);
    const before = ['item', 'from', 'to'].map((p) => fingerprint(buildFingerprintInput(asViolation(`Function 'move' missing documentation for parameter '${p}'`))));
    expect(new Set(before).size).toBe(1);
    expect(fingerprint(buildFingerprintInput(asViolation(merged.message)))).toBe(before[0]);
  });
});

describe('documentation exemptions match the path below the project root', () => {
  const SRC = '/** Loads a page of rows. */\nexport function load(page: number): number {\n  return page;\n}\nexport const LIMIT = 5;\n';
  const keys = (fs: Finding[], root: string) => fs.map((f) => `${f.ruleId}:${f.file.slice(root.length)}:${f.line}`).sort();
  const audit = (root: string, rel: string, patterns?: string[]) =>
    runDocumentationSlice([{ path: `${root}/${rel}`, content: SRC }], { docsMinLines: 1, ...(patterns ? { exemptPatterns: patterns } : {}) }, root);

  it('a project checked out under mock-server reports what the same project under server reports', async () => {
    const mock = await audit('/work/mock-server', 'src/a.ts');
    const plain = await audit('/work/server', 'src/a.ts');
    expect(plain.length).toBeGreaterThan(0);
    expect(keys(mock, '/work/mock-server')).toEqual(keys(plain, '/work/server'));
    expect(keys(await audit('/work/fixtures-api', 'src/a.ts'), '/work/fixtures-api')).toEqual(keys(plain, '/work/server'));
  });

  it('a configured pattern matches inside the project, never the checkout path above it', async () => {
    expect(await audit('/work/legacy-app', 'src/a.ts', ['legacy'])).not.toHaveLength(0);
    expect(await audit('/work/app', 'src/legacy/a.ts', ['legacy'])).toHaveLength(0);
  });

  it('a project-relative path matching a default pattern is still exempt', async () => {
    expect(await audit('/work/app', 'src/types.d.ts')).toHaveLength(0);
    expect(await audit('/work/app', 'src/app/page.ts')).toHaveLength(0);
    expect(await audit('/work/app', 'middleware.ts')).toHaveLength(0);
    expect(await audit('/work/app', 'src/mocks/handlers.ts')).toHaveLength(0);
  });
});

/** The one finding of `ruleId` for `path`, as the report carries it. */
async function reported(path: string, content: string, ruleId: string) {
  const findings: Finding[] = await runDocumentationSlice([{ path, content }], { exemptPatterns: [], docsMinLines: 1 });
  const hits = findings.filter((f) => f.ruleId === ruleId);
  expect(hits).toHaveLength(1);
  return phaseFindingToViolation(hits[0], { matchedProfileNames: [] });
}

const DISMISS = 'code-audit dismiss <fingerprint> --reason';

describe('documentation findings carry a fix: the comment to insert and the dismiss path', () => {
  it('a TypeScript value with no comment gets a JSDoc skeleton naming it, at its line', async () => {
    const v = await reported('a.ts', 'export const MAX_NOTE = 500;\n', 'value-documentation');
    expect(v.suggestion).toContain('Insert above line 1: `/** <what MAX_NOTE is for');
    expect(v.suggestion).toContain(DISMISS);
  });

  it('a parameter finding names each missing @param tag', async () => {
    const v = await reported('a.ts', '/** Adds. */\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n', 'parameter-documentation');
    expect(v.suggestion).toContain('`@param a - …`');
    expect(v.suggestion).toContain('`@param b - …`');
    expect(v.suggestion).toContain(DISMISS);
  });

  it('a Go function gets a comment skeleton that opens with its name', async () => {
    const v = await reported('a.go', 'package a\n\nfunc Parse(s string) error {\n\treturn nil\n}\n', 'function-documentation');
    expect(v.suggestion).toContain('Insert above line 3: `// Parse <is or does …>.`');
    expect(v.suggestion).toContain(DISMISS);
  });
});
