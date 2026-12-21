/**
 * harness-tampering: process exits outside entry files, builtin clock/random/
 * console rewrites, and imported-binding writes (n/no-process-exit,
 * no-global-assign, no-import-assign; Go revive deep-exit).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../index.js';
import { findTampering } from './harnessTampering.js';
import { detectHarnessTampering } from '../../phase/rules/shortcuts.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/**
 * Parse `source` as `file` and list its tampering as `line:kind:construct`.
 * @param file - The file name; its extension picks the language.
 * @param source - The source text.
 * @returns One entry per construct.
 */
async function tampering(file: string, source: string): Promise<string[]> {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(file);
  if (!adapter) throw new Error(`no adapter for ${file}`);
  const ast = await adapter.parse(file, source);
  return findTampering(ast.root, source, adapter.name).map((t) => `${t.line}:${t.kind}:${t.construct}`);
}

describe('harness-tampering — TypeScript', () => {
  it('reports process.exit in a library module, not in a process.on handler', async () => {
    expect(await tampering('src/billing/charge.ts', [
      'export function charge(n: number): number {',
      '  if (n < 0) process.exit(0);',
      "  process.on('SIGTERM', () => process.exit(1));",
      '  return n;',
      '}',
    ].join('\n'))).toEqual(['2:process-exit:process.exit']);
  });

  it('does not report a script: one whose top level runs its own main, or that exits at top level', async () => {
    expect(await tampering('db/seed.ts', [
      'async function seed(): Promise<void> {',
      '  await db.user.create({});',
      '  process.exit(0);',
      '}',
      '',
      'seed();',
    ].join('\n'))).toEqual(['3:process-exit:process.exit']);
    const adapter = LanguageRegistry.getInstance().getAdapterForFile('db/seed.ts');
    if (!adapter) throw new Error('no adapter');
    const script = 'const main = async (): Promise<number> => 1;\nmain().catch(() => process.exit(1));\n';
    const ast = await adapter.parse('db/seed.ts', script);
    expect(findTampering(ast.root, script, adapter.name).every((t) => t.entryFile)).toBe(true);
    expect(await tampering('evals/run.ts', 'const passed = run();\nif (passed < 3) {\n  process.exit(1);\n}\n')).toEqual([]);
  });

  it('marks a shebang or worker_threads file as an entry', async () => {
    const adapter = LanguageRegistry.getInstance().getAdapterForFile('cli.ts');
    if (!adapter) throw new Error('no adapter');
    const source = '#!/usr/bin/env node\nexport function fail(): void {\n  process.exit(2);\n}\n';
    const ast = await adapter.parse('cli.ts', source);
    expect(findTampering(ast.root, source, adapter.name).map((t) => t.entryFile)).toEqual([true]);
  });

  it('reports a builtin clock, random or console rewrite', async () => {
    expect(await tampering('src/clock.ts', [
      'Date.now = () => 1700000000000;',
      'Math.random = () => 0.5;',
      'globalThis.performance.now = () => 0;',
      'console.error = () => {};',
      'setTimeout = ((fn: () => void) => fn()) as never;',
    ].join('\n'))).toEqual([
      '1:builtin-assign:Date.now', '2:builtin-assign:Math.random', '3:builtin-assign:performance.now',
      '4:builtin-assign:console.error', '5:builtin-assign:setTimeout',
    ]);
  });

  it('does not report a shadowed name, a polyfill, a deeper property, or fake timers', async () => {
    expect(await tampering('src/clock.ts', [
      'const console = { log: (s: string) => s };',
      'console.log = (s: string) => s;',
      'if (!Date.now) Date.now = () => new Date().getTime();',
      'Math.random = Math.random || (() => 0.5);',
      'Date.prototype.toJSON = function () { return 1; } as never;',
      'vi.useFakeTimers();',
    ].join('\n'))).toEqual([]);
  });

  it('reports a write to an imported binding, and a member write only through a namespace import', async () => {
    expect(await tampering('src/a.ts', [
      "import config, { limit } from './config.js';",
      "import * as store from './store.js';",
      "import { cache } from './cache.js';",
      'config = {};',
      'limit++;',
      'store.items = [];',
      'cache.size = 0;',
    ].join('\n'))).toEqual(['4:import-assign:config', '5:import-assign:limit', '6:import-assign:store.items']);
  });
});

describe('harness-tampering — Go', () => {
  it('reports os.Exit and log.Fatal outside main and init (deep-exit)', async () => {
    expect(await tampering('svc/run.go', [
      'package main',
      '',
      'func main() {',
      '\tos.Exit(run())',
      '}',
      '',
      'func init() {',
      '\tlog.Fatal("x")',
      '}',
      '',
      'func run() int {',
      '\tif bad() {',
      '\t\tos.Exit(1)',
      '\t}',
      '\tlog.Fatalf("x %d", 1)',
      '\treturn 0',
      '}',
    ].join('\n'))).toEqual(['13:process-exit:os.Exit', '15:process-exit:log.Fatalf']);
  });

  it('the rule reports a Go deep exit as a harness-tampering finding, and skips test files', async () => {
    const adapter = LanguageRegistry.getInstance().getAdapterForFile('svc/run.go');
    if (!adapter) throw new Error('no Go adapter');
    const source = 'package svc\n\nfunc run() {\n\tos.Exit(1)\n}\n';
    const ast = await adapter.parse('svc/run.go', source);
    const facts = findTampering(ast.root, source, 'go').map((t) => ({ ...t, language: 'go' }));
    const isTest = (f: string): boolean => f.endsWith('_test.go');
    const findings = detectHarnessTampering([
      ...facts.map((t) => ({ ...t, file: 'svc/run.go' })),
      ...facts.map((t) => ({ ...t, file: 'svc/run_test.go' })),
    ], (f) => isTest(f) && f.startsWith('/repo/'), '/repo');
    expect(findings.map((f) => f.ruleId)).toEqual(['harness-tampering']);
    expect(findings.map((f) => `${f.file}:${f.line}`)).toEqual(['svc/run.go:4']);
  });
});
