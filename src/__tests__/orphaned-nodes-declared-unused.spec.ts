/**
 * orphaned-nodes respects the language's own "unused on purpose" directive on
 * the declaration: the author has already recorded that nothing uses it.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';
import { parseFile } from '../languages/adapterBridge.js';
import { PRODUCERS } from '../phase/producers.js';
import { analyzeDependencyGraph } from '../phase/runner.js';
import type { ParsedFile } from '../phase/types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** Names of the orphaned-nodes findings for one file. */
async function orphans(path: string, source: string): Promise<string[]> {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(path);
  const ast = parseFile(path, source);
  if (!ast || !adapter) throw new Error(`no parse for ${path}`);
  const format = path.endsWith('.go') ? 'go' : 'typescript';
  const file = { file: path, format, source, ast, adapter } as ParsedFile;
  try {
    const entities = PRODUCERS['cross-language-entities'][format].process(file);
    const findings = await analyzeDependencyGraph(entities, {});
    return findings.filter((f) => f.ruleId === 'orphaned-nodes').map((f) => f.symbol as string).sort();
  } finally {
    ast.dispose?.();
  }
}

describe('orphaned-nodes — a declaration marked unused on purpose', () => {
  it('TS: oxlint, eslint (with a description), a bare directive and biome are honored', async () => {
    const src = [
      '// oxlint-disable-next-line eslint/no-unused-vars',
      'async function seed() { return 1; }',
      '// eslint-disable-next-line @typescript-eslint/no-unused-vars -- kept for the docs example',
      'const history = () => 2;',
      '// eslint-disable-next-line',
      'function anyRule() { return 3; }',
      '// biome-ignore lint/correctness/noUnusedVariables: manual script',
      'function viaBiome() { return 4; }',
      'function sameLine() { return 5; } // eslint-disable-line no-unused-vars',
    ].join('\n');
    expect(await orphans('/fixture/examples.ts', src)).toEqual([]);
  });

  it('TS: another rule\'s suppression, or a plain comment, is still reported', async () => {
    const src = [
      '// eslint-disable-next-line no-console',
      'function logs() { console.log(1); }',
      '// TODO: shared function',
      'function stub() { return 0; }',
    ].join('\n');
    expect(await orphans('/fixture/other.ts', src)).toEqual(['logs', 'stub']);
  });

  it('Go: //nolint:unused and a bare //nolint are honored; //nolint:errcheck is not', async () => {
    const src = [
      'package lib',
      '',
      '//nolint:unused // kept for the migration',
      'func keep() int { return 1 }',
      '',
      'func bare() int { return 2 } //nolint',
      '',
      '//nolint:errcheck',
      'func other() int { return 3 }',
    ].join('\n');
    expect(await orphans('/fixture/lib/lib.go', src)).toEqual(['other']);
  });
});
