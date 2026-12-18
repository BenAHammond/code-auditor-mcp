/**
 * stub-body / empty-catch: placeholders that ship as if they were done
 * (TypeScript "Implement interface" and gopls stub text; ESLint no-empty).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { findStubBodies } from './stubBodies.js';
import { detectStubBodies } from './rules/shortcuts.js';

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
 * Parse `source` as `file` and list its placeholders as `line:kind:construct`.
 * @param file - The file name; its extension picks the language.
 * @param source - The source text.
 * @returns One `line:kind:construct` per placeholder.
 */
async function stubs(file: string, source: string): Promise<string[]> {
  const adapter = adapterFor(file);
  const ast = await adapter.parse(file, source);
  return findStubBodies(ast.root, source, adapter.name).map((s) => `${s.line}:${s.kind}:${s.construct}`);
}

describe('stub bodies — TypeScript', () => {
  it('reports a not-implemented function, method and arrow', async () => {
    expect(await stubs('a.ts', [
      "export function refund() { throw new Error('not implemented') }",
      'class Cart {',
      '  total(): number {',
      '    throw new Error("Method not implemented.");',
      '  }',
      '}',
      "export const pay = () => { throw new Error('TODO: pay'); };",
    ].join('\n'))).toEqual(['1:stub-body:refund', '3:stub-body:total', '7:stub-body:pay']);
  });

  it('does not report an abstract-class hook, a real throw, or a body that does more', async () => {
    expect(await stubs('a.ts', [
      'export abstract class Store {',
      "  load(): void { throw new Error('not implemented'); }",
      '}',
      "export function check(x: number) { throw new Error('negative amount'); }",
      "export function later(x: number) { if (x) return 1; throw new Error('not implemented'); }",
    ].join('\n'))).toEqual([]);
  });

  it('reports an empty catch, not one whose comment says why', async () => {
    expect(await stubs('a.ts', [
      'try { save(); } catch {}',
      'try { save(); } catch (e) {',
      '  // best effort: the cache is rebuilt on the next read',
      '}',
      'try { save(); } catch (e) { log(e); }',
    ].join('\n'))).toEqual(['1:empty-catch:catch']);
  });
});

describe('stub bodies — Go', () => {
  it('reports a function and a method that only panic unimplemented', async () => {
    expect(await stubs('a.go', [
      'package svc',
      '',
      'type S struct{}',
      '',
      'func Refund() error { panic("not implemented") }',
      '',
      'func (s *S) Total() int {',
      '\tpanic("unimplemented")',
      '}',
      '',
      'func Must(err error) {',
      '\tpanic(err)',
      '}',
    ].join('\n'))).toEqual(['5:stub-body:Refund', '7:stub-body:Total']);
  });

  it('the rule reports a Go stub as a stub-body finding on its line', async () => {
    const file = 'svc.go';
    const source = 'package svc\n\nfunc Refund() error { panic("not implemented") }\n';
    const adapter = adapterFor(file);
    const ast = await adapter.parse(file, source);
    const findings = detectStubBodies(findStubBodies(ast.root, source, adapter.name).map((s) => ({ ...s, file })));
    expect(findings.map((f) => f.ruleId)).toEqual(['stub-body']);
    expect(findings.map((f) => `${f.file}:${f.line}`)).toEqual(['svc.go:3']);
  });
});

describe('always-true check', () => {
  it('reports an equals or Go Validate whose whole body is return true, on the return line', async () => {
    expect(await stubs('money.ts', [
      'export class Money {',
      '  constructor(private cents: number) {}',
      '  equals(other: Money): boolean {',
      '    return true;',
      '  }',
      '}',
      'export const isValid = (s: string): boolean => { return true };',
    ].join('\n'))).toEqual(['4:always-true:equals', '7:always-true:isValid']);
    expect(await stubs('order.go', 'package order\n\ntype Order struct{}\n\nfunc (o Order) Validate() bool {\n\treturn true\n}\n'))
      .toEqual(['6:always-true:Validate']);
  });

  it('does not report a real comparison, another name, false, or an abstract hook', async () => {
    expect(await stubs('money.ts', [
      'export class Money {',
      '  constructor(private cents: number) {}',
      '  equals(other: Money): boolean { return this.cents === other.cents; }',
      '  isEnabled(): boolean { return true; }',
      '  verify(): boolean { return false; }',
      '}',
      'export abstract class Rule { check(): boolean { return true; } }',
    ].join('\n'))).toEqual([]);
  });

  it('the rule reports a Go Validate as an always-true-check finding', async () => {
    const file = 'order.go';
    const source = 'package order\n\ntype Order struct{}\n\nfunc (o Order) Validate() bool {\n\treturn true\n}\n';
    const adapter = adapterFor(file);
    const ast = await adapter.parse(file, source);
    const findings = detectStubBodies(findStubBodies(ast.root, source, adapter.name).map((s) => ({ ...s, file })));
    expect(findings.map((f) => f.ruleId)).toEqual(['always-true-check']);
    expect(findings.map((f) => `${f.file}:${f.line}`)).toEqual(['order.go:6']);
  });
});
