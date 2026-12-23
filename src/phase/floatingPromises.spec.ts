/**
 * floating-promise: an unawaited call to an async function declared in the repo
 * (typescript-eslint no-floating-promises, without types).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { tempDir } from '../__tests__/helpers/tempDir.js';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { AsyncExportResolver, asyncFloatingCalls } from '../languages/typescript/floatingPromises.js';
import { findFloatingCalls } from '../languages/typescript/floatingCalls.js';
import { detectFloatingPromises } from './rules/shortcuts.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/**
 * Write `files` under a temp root, then list the floating calls of `file` whose callee returns a promise, as `line:callee`.
 * @param files - Relative path → content.
 * @param file - The audited file.
 * @returns One entry per floating call.
 */
async function floating(files: Record<string, string>, file: string): Promise<string[]> {
  const root = tempDir('ca-float-');
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(file);
  if (!adapter) throw new Error('no adapter');
  const ast = await adapter.parse(file, files[file]);
  const resolver = new AsyncExportResolver();
  const abs = path.join(root, file);
  return findFloatingCalls(ast.root, files[file]).filter((c) => resolver.isAsync(abs, c)).map((c) => `${c.line}:${c.callee}`);
}

describe('floating-promise', () => {
  it('reports a bare call of a local async function in a non-async handler', async () => {
    expect(await floating({
      'src/order.ts': [
        'async function save(o: unknown): Promise<void> {}',
        'const load = async (id: string) => ({ id });',
        'function fetchAll(): Promise<unknown[]> { return Promise.resolve([]); }',
        'export function onSubmit(order: unknown): void {',
        '  save(order);',
        "  load('1');",
        '  fetchAll();',
        '}',
      ].join('\n'),
    }, 'src/order.ts')).toEqual(['5:save', '6:load', '7:fetchAll']);
  });

  it('reports an imported async export, not a sync one', async () => {
    expect(await floating({
      'src/store.ts': 'export async function save(o: unknown) {}\nexport function log(o: unknown) {}\nexport const sync = async () => {};\n',
      'src/handler.ts': "import { save, log, sync } from './store.js';\nexport function on(o: unknown): void {\n  save(o);\n  log(o);\n  sync();\n}\n",
    }, 'src/handler.ts')).toEqual(['3:save', '5:sync']);
  });

  it('does not report an awaited, voided, returned, chained or assigned call, or a sync function', async () => {
    expect(await floating({
      'src/order.ts': [
        'async function save(o: unknown): Promise<void> {}',
        'function log(o: unknown): void {}',
        'export async function a(o: unknown) { await save(o); }',
        'export function b(o: unknown) { void save(o); }',
        'export function c(o: unknown) { return save(o); }',
        'export function d(o: unknown) { save(o).catch(log); }',
        'export function e(o: unknown) { const p = save(o); return p; }',
        'export function f(o: unknown) { log(o); }',
      ].join('\n'),
    }, 'src/order.ts')).toEqual([]);
  });

  it('the rule reports a local floating call as a floating-promise finding on its line', () => {
    const findings = detectFloatingPromises(asyncFloatingCalls([{ file: 'src/order.ts', line: 5, column: 3, callee: 'save', local: true }], '/p'));
    expect(findings.map((f) => f.ruleId)).toEqual(['floating-promise']);
    expect(findings[0].line).toBe(5);
  });
});
