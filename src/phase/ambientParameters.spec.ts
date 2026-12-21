/**
 * Ambient parameters (`LanguageAdapter.isAmbientParameter`) are not counted:
 * Go's `context.Context` and TypeScript's `this` pseudo-parameter carry scope,
 * not caller-chosen inputs, so parameter-count and @param checks skip them.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { parseOne } from './runner.js';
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
  });

  it('TypeScript: the this pseudo-parameter', async () => {
    const [fn] = await functionsOf('/p/a.ts', 'function f(this: Window, a: string, b?: number) {}\n', 'typescript');
    expect(fn.parameterCount).toBe(2);
    expect(fn.parameterNames).toEqual(['a', 'b']);
  });
});
