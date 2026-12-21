/**
 * Go methods that the interface they implement documents are not asked for a
 * doc comment, as in revive's `exported` rule: Error, Read, ServeHTTP, String,
 * Write and Unwrap, and Len/Less/Swap on a type that has all three
 * (sort.Interface), even when the three are spread over the package's files.
 * A method matches by name and parameter count, so a domain method that only
 * shares a name is still reported, as is any other undocumented exported
 * method. In-memory sources.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runDocumentationSlice } from '../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

const HEAD = '// Package shapes holds shapes.\npackage shapes\n\n';

/** The method names method-documentation reports over the files. */
async function reported(files: { path: string; content: string }[]): Promise<string[]> {
  const findings = await runDocumentationSlice(files, { exemptPatterns: [], docsMinLines: 1 });
  return findings.filter((f) => f.ruleId === 'method-documentation').map((f) => f.symbol ?? '').sort();
}

describe('Go interface-documented methods', () => {
  it('Error, String, Unwrap, Read, Write and ServeHTTP are not reported; other methods are', async () => {
    const src = HEAD + [
      '// Fault is a failure.', 'type Fault struct{ cause error }', '',
      'func (f Fault) Error() string { return "fault" }',
      'func (f Fault) String() string { return "fault" }',
      'func (f Fault) Unwrap() error { return f.cause }',
      'func (f Fault) Read(p []byte) (int, error) { return 0, nil }',
      'func (f Fault) Write(p []byte) (int, error) { return 0, nil }',
      'func (f Fault) ServeHTTP(w any, r any) {}',
      'func (f Fault) Retry() bool { return false }', '',
    ].join('\n');
    expect(await reported([{ path: 'shapes/fault.go', content: src }])).toEqual(['Fault.Retry']);
  });

  it('Len, Less and Swap are not reported on a type that has all three, across files', async () => {
    const a = HEAD + '// ByArea sorts shapes by area.\ntype ByArea []int\n\nfunc (s ByArea) Len() int { return len(s) }\nfunc (s ByArea) Less(i, j int) bool { return s[i] < s[j] }\n';
    const b = HEAD + 'func (s ByArea) Swap(i, j int) { s[i], s[j] = s[j], s[i] }\n';
    expect(await reported([{ path: 'shapes/a.go', content: a }, { path: 'shapes/b.go', content: b }])).toEqual([]);
  });

  it('a method that only shares the name, with another signature, is still reported', async () => {
    const src = HEAD + '// Store keeps records.\ntype Store struct{}\n\nfunc (s *Store) Read(ctx any, id string) (string, error) { return "", nil }\nfunc (s *Store) String(verbose bool) string { return "" }\n';
    expect(await reported([{ path: 'shapes/store.go', content: src }])).toEqual(['Store.Read', 'Store.String']);
  });

  it('a Len on a type without Less and Swap is still reported', async () => {
    const src = HEAD + '// Bag holds items.\ntype Bag []int\n\nfunc (b Bag) Len() int { return len(b) }\n';
    expect(await reported([{ path: 'shapes/bag.go', content: src }])).toEqual(['Bag.Len']);
  });

  it('a TypeScript method named String or Error is still reported', async () => {
    const src = '/** A fault. */\nexport class Fault {\n  String(): string {\n    return "f";\n  }\n}\n';
    expect(await reported([{ path: 'fault.ts', content: src }])).toEqual(['Fault.String']);
  });
});
