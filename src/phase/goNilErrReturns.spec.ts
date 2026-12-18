/**
 * nil-error-return: a Go `if err != nil` block that returns nil for the error
 * without using it (nilerr).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { findNilErrReturns } from './goNilErrReturns.js';
import { detectNilErrReturns } from './rules/goRules.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/**
 * Parse Go source and list its nil-error returns as `line:err:fn`.
 * @param source - The Go source.
 * @returns One entry per return.
 */
async function nilErrs(source: string): Promise<string[]> {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile('a.go');
  if (!adapter) throw new Error('no Go adapter');
  const ast = await adapter.parse('a.go', source);
  return findNilErrReturns(ast.root, source).map((r) => `${r.line}:${r.err}:${r.fn}`);
}

const go = (...lines: string[]): string => ['package svc', '', ...lines].join('\n');

describe('nil-error-return', () => {
  it('reports a checked error replaced by nil, in a function and an if-initializer', async () => {
    expect(await nilErrs(go(
      'func Load(id string) (*User, error) {',
      '\tu, err := fetch(id)',
      '\tif err != nil {',
      '\t\treturn nil, nil',
      '\t}',
      '\treturn u, nil',
      '}',
      '',
      'func Ping() error {',
      '\tif err := db.Ping(); err != nil {',
      '\t\treturn nil',
      '\t}',
      '\treturn nil',
      '}',
    ))).toEqual(['6:err:Load', '13:err:Ping']);
  });

  it('does not report a block that uses the error, a pointer check, a non-error function, a nolint, or an os.IsNotExist check', async () => {
    expect(await nilErrs(go(
      'func A() error {',
      '\terr := run()',
      '\tif err != nil {',
      '\t\tlog.Printf("run: %v", err)',
      '\t\treturn nil',
      '\t}',
      '\treturn nil',
      '}',
      '',
      'func B() error {',
      '\tp, err := find()',
      '\tif p != nil {',
      '\t\treturn nil',
      '\t}',
      '\treturn err',
      '}',
      '',
      'func C() *T {',
      '\tt, err := make2()',
      '\tif err != nil {',
      '\t\treturn nil',
      '\t}',
      '\treturn t',
      '}',
      '',
      'func D() error {',
      '\terr := run()',
      '\tif err != nil {',
      '\t\treturn nil //nolint:nilerr // best effort cleanup',
      '\t}',
      '\treturn nil',
      '}',
      '',
      'func F(p string) error {',
      '\t_, err := os.Stat(p)',
      '\tif os.IsNotExist(err) {',
      '\t\treturn nil',
      '\t}',
      '\treturn err',
      '}',
      '',
      'func E() error {',
      '\tif err := run(); err != nil {',
      '\t\treturn fmt.Errorf("run: %w", err)',
      '\t}',
      '\treturn nil',
      '}',
    ))).toEqual([]);
  });

  it('judges a func literal on its own result, not its parent\'s', async () => {
    expect(await nilErrs(go(
      'func Outer() {',
      '\tf := func() error {',
      '\t\tv, err := get()',
      '\t\tif err != nil {',
      '\t\t\treturn nil',
      '\t\t}',
      '\t\t_ = v',
      '\t\treturn nil',
      '\t}',
      '\t_ = f',
      '}',
    ))).toEqual(['7:err:func literal']);
  });

  it('the rule reports each as a nil-error-return finding on the return line', async () => {
    const source = go('func Ping() error {', '\tif err := db.Ping(); err != nil {', '\t\treturn nil', '\t}', '\treturn nil', '}');
    const adapter = LanguageRegistry.getInstance().getAdapterForFile('a.go');
    if (!adapter) throw new Error('no Go adapter');
    const ast = await adapter.parse('a.go', source);
    const findings = detectNilErrReturns(findNilErrReturns(ast.root, source).map((r) => ({ ...r, file: 'a.go' })));
    expect(findings.map((f) => `${f.ruleId}:${f.line}`)).toEqual(['nil-error-return:5']);
  });
});
