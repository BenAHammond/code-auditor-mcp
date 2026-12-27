/**
 * Ambient parameters (`LanguageAdapter.isAmbientParameter`) are not counted:
 * Go's `context.Context` and TypeScript's `this` pseudo-parameter carry scope,
 * not caller-chosen inputs, so parameter-count and @param checks skip them.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runFileSymbolsSlice } from './runner.js';
import { parseOne } from './parseFile.js';
import { fileProducerFor } from './producers.js';
import type { FileFunctionSymbol, FileSymbols } from '../facts/symbols.js';

async function functionsOf(path: string, content: string, format: 'go' | 'typescript'): Promise<FileFunctionSymbol[]> {
  const file = (await parseOne({ path, content }))!;
  const symbols = fileProducerFor('file-symbols', format)!.process(file) as FileSymbols[];
  return symbols.filter((s): s is FileFunctionSymbol => s.kind === 'function');
}

describe('ambient parameters are not counted', () => {
  beforeAll(async () => { initializeLanguages(); await initParsers(); });

  it('Go: a context.Context parameter', async () => {
    const [fn] = await functionsOf('/p/a.go', 'package p\n\nimport "context"\n\nfunc F(ctx context.Context, a, b string) {}\n', 'go');
    expect(fn.parameterCount).toBe(2);
    expect(fn.parameterNames).toEqual(['a', 'b']);
    expect(fn.ambientParameterNames).toEqual(['ctx']);
  });

  it('TypeScript: the this pseudo-parameter', async () => {
    const [fn] = await functionsOf('/p/a.ts', 'function f(this: Window, a: string, b?: number) {}\n', 'typescript');
    expect(fn.parameterCount).toBe(2);
    expect(fn.parameterNames).toEqual(['a', 'b']);
  });
});

describe('parameter-count says what it counted and how to cut it down, in the file\'s language', () => {
  beforeAll(async () => { initializeLanguages(); await initParsers(); });
  const paramCount = async (path: string, content: string) =>
    (await runFileSymbolsSlice([{ path, content }], { maxParametersPerMethod: 6 })).filter((f) => f.ruleId === 'parameter-count');

  it('Go with a context: counts besides ctx and names a params struct with ctx kept first', async () => {
    const [f] = await paramCount('/p/store.go',
      'package p\n\nimport "context"\n\nfunc load(ctx context.Context, a, b, c, d string, e int64, f, g string) {}\n');
    expect(f.message).toContain('has 7 parameters besides ctx, exceeding the maximum of 6');
    expect(f.resolution?.summary).toContain('into a params struct');
    expect(f.resolution?.summary).toContain('other than ctx');
    expect(f.resolution?.summary).toContain('keep ctx as the first argument');
    expect(f.message).not.toContain('options object');
  });

  it('Go without a context: a params struct, no mention of ctx', async () => {
    const [f] = await paramCount('/p/stack.go', 'package p\n\nfunc build(a, b, c, d, e, f, g string) {}\n');
    expect(f.message).toContain('has 7 parameters, exceeding the maximum of 6');
    expect(f.resolution?.summary).toMatch(/^Group the 7 parameters of "build" into a params struct \(`type buildParams struct\{…\}`\)\. If each parameter is independent .*code-audit dismiss/);
  });

  it('TypeScript: unchanged, an options object', async () => {
    const [f] = await paramCount('/p/a.ts', 'export function combine(a, b, c, d, e, f, g) { return a; }\n');
    expect(f.message).toContain('has 7 parameters, exceeding the maximum of 6');
    expect(f.resolution?.summary).toMatch(/^Bundle the 7 parameters of "combine" into an options object\. If each parameter is independent .*code-audit dismiss/);
  });
});
