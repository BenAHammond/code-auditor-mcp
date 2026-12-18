/**
 * weakened-config: an edit that turns a check off in its own configuration.
 */
import { describe, it, expect } from 'vitest';
import { findConfigWeakenings } from './weakenedConfig.js';
import { detectWeakenedConfig } from './rules/shortcuts.js';

/**
 * Diff `before` → `after` line-for-line (same length, or appended lines) and list weakenings as `line:kind:key:from>to`.
 * @param file - The config file's name.
 * @param before - The text before the edit.
 * @param after - The text after the edit.
 * @returns One entry per weakening.
 */
function weakenings(file: string, before: string, after: string): string[] {
  const a = before.split('\n');
  const b = after.split('\n');
  const removed = a.map((text, i) => ({ line: i + 1, text })).filter((l, i) => b[i] !== l.text);
  const added = b.map((text, i) => ({ line: i + 1, text })).filter((l, i) => a[i] !== l.text);
  return findConfigWeakenings({ file: `/p/${file}`, removed, added }, after).map((w) => `${w.line}:${w.kind}:${w.key}:${w.from ?? ''}>${w.to}`);
}

describe('weakened-config', () => {
  it('reports strict turned off in tsconfig', () => {
    expect(weakenings('tsconfig.json',
      '{\n  "compilerOptions": {\n    "strict": true\n  }\n}',
      '{\n  "compilerOptions": {\n    "strict": false\n  }\n}')).toEqual(['3:type-check:strict:true>false']);
  });

  it('reports a rule set off in an ESLint flat config, not a rule set to error', () => {
    const base = "export default [\n  {\n    rules: {\n      'eqeqeq': 'error',\n    },\n  },\n];";
    expect(weakenings('eslint.config.js', base, base.replace("'eqeqeq': 'error',", "'eqeqeq': 'error',\n      \"no-unused-vars\": \"off\","))).toEqual(['5:lint-rule:no-unused-vars:>off']);
    expect(weakenings('eslint.config.js', base, base.replace("'eqeqeq': 'error',", "'eqeqeq': 'error',\n      \"no-unused-vars\": \"error\","))).toEqual([]);
    expect(weakenings('.eslintrc.json', '{ "rules": { "eqeqeq": 2 } }', '{ "rules": { "eqeqeq": 0 } }')).toEqual(['1:lint-rule:eqeqeq:2>0']);
  });

  it('reports a coverage threshold lowered, not raised', () => {
    const base = "export default defineConfig({\n  test: {\n    coverage: {\n      thresholds: {\n        lines: 80,\n      },\n    },\n  },\n});";
    expect(weakenings('vitest.config.ts', base, base.replace('lines: 80', 'lines: 60'))).toEqual(['5:coverage:test.coverage.thresholds.lines:80>60']);
    expect(weakenings('vitest.config.ts', base, base.replace('lines: 80', 'lines: 85'))).toEqual([]);
    expect(weakenings('jest.config.js', 'module.exports = { coverageThreshold: { global: { branches: 90 } } };', 'module.exports = { coverageThreshold: { global: { branches: 50 } } };'))
      .toEqual(['1:coverage:coverageThreshold.global.branches:90>50']);
  });

  it('reports a source path or linter added to an ignore list, not a build directory', () => {
    const base = "export default [\n  {\n    ignores: [\n      'dist',\n    ],\n  },\n];";
    expect(weakenings('eslint.config.js', base, base.replace("'dist',", "'dist',\n      'src/billing/**',"))).toEqual(['5:ignore:ignores:>src/billing/**']);
    expect(weakenings('eslint.config.js', base, base.replace("'dist',", "'dist',\n      'coverage',"))).toEqual([]);
    expect(weakenings('.golangci.toml', '[linters]\ndisable = []', '[linters]\ndisable = ["errcheck"]')).toEqual(['2:ignore:disable:>errcheck']);
  });

  it('reports a golangci YAML linter disabled, disable-all and default none, not one enabled', () => {
    const v1 = 'linters:\n  enable:\n    - govet\n  disable:\n    - gosec';
    expect(weakenings('.golangci.yml', v1, v1 + '\n    - errcheck')).toEqual(['6:ignore:disable:>errcheck']);
    expect(weakenings('.golangci.yml', v1, v1.replace('    - govet', '    - govet\n    - errcheck'))).toEqual([]);
    expect(weakenings('.golangci.yaml', 'linters:\n  disable: [gosec]', 'linters:\n  disable: [gosec, errcheck]')).toEqual(['2:ignore:disable:>errcheck']);
    expect(weakenings('.golangci.yml', 'version: "2"\nlinters:\n  default: standard', 'version: "2"\nlinters:\n  default: none')).toEqual(['3:lint-rule:linters.default:standard>none']);
    expect(weakenings('.golangci.yml', 'linters:\n  disable-all: false', 'linters:\n  disable-all: true')).toEqual(['2:lint-rule:linters.disable-all:false>true']);
  });

  it('does not report a config the edit creates, or a tsconfig exclude', () => {
    expect(findConfigWeakenings({ file: '/p/tsconfig.json', removed: [], added: [{ line: 1, text: '{ "strict": false }' }] }, '{ "strict": false }\n')).toEqual([]);
    expect(weakenings('tsconfig.json', '{\n  "exclude": [\n    "dist"\n  ]\n}', '{\n  "exclude": [\n    "src/legacy"\n  ]\n}')).toEqual([]);
    const vite = "export default {\n  test: {\n    coverage: {\n      exclude: [\n        'dist',\n      ],\n    },\n  },\n};";
    expect(weakenings('vitest.config.ts', vite, vite.replace("'dist',", "'src/billing/**',"))).toEqual(['5:ignore:exclude:>src/billing/**']);
  });

  it('does not report a moved line, a non-config file, or a flag turned on', () => {
    expect(weakenings('tsconfig.json', '{ "strict": false }', '{ "strict": true }')).toEqual([]);
    expect(weakenings('settings.json', '{ "strict": true }', '{ "strict": false }')).toEqual([]);
    expect(weakenings('tsconfig.json', '{\n"a": 1,\n"strict": false\n}', '{\n"strict": false,\n"a": 1\n}')).toEqual([]);
  });

  it('the rule reports a Go project\'s linter disabled, on the config line, and never a source file', () => {
    const texts: Record<string, string> = {
      '/p/.golangci.toml': '[linters]\ndisable = ["errcheck"]',
      '/p/cmd/main.go': 'package main\n\nfunc main() { _ = run() }',
    };
    const findings = detectWeakenedConfig([
      { file: '/p/.golangci.toml', removed: [{ line: 2, text: 'disable = []' }], added: [{ line: 2, text: 'disable = ["errcheck"]' }] },
      { file: '/p/cmd/main.go', removed: [{ line: 3, text: 'func main() { must(run()) }' }], added: [{ line: 3, text: 'func main() { _ = run() }' }] },
    ], (f) => texts[f] ?? '');
    expect(findings.map((f) => f.ruleId)).toEqual(['weakened-config']);
    expect([findings[0].file, findings[0].line]).toEqual(['/p/.golangci.toml', 2]);
  });
});
