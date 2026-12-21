/**
 * unreachable-code and constant-condition: an edit that short-circuits code.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../index.js';
import { findShortCircuits } from './shortCircuits.js';
import { detectShortCircuits } from '../../phase/rules/shortcuts.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/**
 * The registered adapter for a file name; fails the test when there is none.
 * @param file - The file name; its extension picks the language.
 * @returns The adapter.
 */
function adapterFor(file: string) {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(file);
  if (!adapter) throw new Error(`no adapter for ${file}`);
  return adapter;
}

/**
 * Parse `source` as `file` and list its short-circuits as `kind:line[:from-to]`.
 * @param file - The file name; its extension picks the language.
 * @param source - The source text.
 * @returns One entry per short-circuit.
 */
async function circuits(file: string, source: string): Promise<string[]> {
  const adapter = adapterFor(file);
  const ast = await adapter.parse(file, source);
  return findShortCircuits(ast.root, source, adapter.name)
    .map((c) => `${c.kind}:${c.line}${c.unreachable ? `:${c.unreachable.from}-${c.unreachable.to}` : ''}`);
}

describe('short-circuits — TypeScript', () => {
  it('reports a return that makes the rest of the function unreachable, naming those lines', async () => {
    expect(await circuits('order.ts', [
      'export function validateOrder(order: Order): boolean {',
      '  return true;',
      '  if (!order.items.length) return false;',
      '  return order.total > 0;',
      '}',
    ].join('\n'))).toEqual(['unreachable-code:2:3-4']);
  });

  it('reports a condition made constant by || true or && false, and a literal test', async () => {
    expect(await circuits('a.ts', [
      'if (user.isAdmin || true) grant();',
      'const v = ready && false ? 1 : 2;',
      'if (false) legacy();',
    ].join('\n'))).toEqual(['constant-condition:1', 'constant-condition:2', 'constant-condition:3']);
  });

  it('names the constant value in the message', async () => {
    const file = 'a.ts';
    const source = 'if (user.isAdmin || true) grant();\nif (ready && false) go();\n';
    const adapter = adapterFor(file);
    const ast = await adapter.parse(file, source);
    const findings = detectShortCircuits(findShortCircuits(ast.root, source, adapter.name).map((c) => ({ ...c, file })));
    expect(findings.map((f) => f.message.match(/always (true|false)/)?.[1])).toEqual(['true', 'false']);
  });

  it('does not report a guard clause, while (true), hoisted declarations or a bare var', async () => {
    expect(await circuits('a.ts', [
      'export function f(items: number[]) {',
      '  if (!items.length) return [];',
      '  while (true) { if (items.pop()) break; }',
      '  return helper();',
      '  function helper() { return items; }',
      '  var later;',
      '}',
    ].join('\n'))).toEqual([]);
  });
});

describe('short-circuits — Go', () => {
  it('reports a return or panic before statements, and if cond || true; not a labeled statement', async () => {
    expect(await circuits('a.go', [
      'package p',
      '',
      'func f(x int) int {',
      '\tif x > 0 || true {',
      '\t\treturn 1',
      '\t}',
      '\tpanic("stop")',
      '\tx++',
      '\treturn x',
      '}',
      '',
      'func g() {',
      '\tgoto done',
      'done:',
      '\treturn',
      '}',
    ].join('\n'))).toEqual(['constant-condition:4', 'unreachable-code:7:8-9']);
  });

  it('the rules report Go facts under their own ids', async () => {
    const file = 'a.go';
    const source = 'package p\n\nfunc f(x int) int {\n\treturn 1\n\tif x > 0 || true {\n\t\tprintln()\n\t}\n\treturn 0\n}\n';
    const adapter = adapterFor(file);
    const ast = await adapter.parse(file, source);
    const findings = detectShortCircuits(findShortCircuits(ast.root, source, adapter.name).map((c) => ({ ...c, file })));
    expect(findings.map((f) => f.ruleId)).toEqual(['unreachable-code', 'constant-condition']);
    expect(findings.map((f) => f.line)).toEqual([4, 5]);
  });
});
