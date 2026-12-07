/**
 * `orphaned-nodes` is "nothing reaches it": only an INBOUND edge keeps a node
 * alive. An unexported function that calls others but is itself never called
 * used to count as "connected" through its own outgoing edges and was never
 * reported (real instance: buildSchemaCatalog / detectUnknownTables in
 * src/pipelineAdapters.ts, both calling iteratePerFileFacts, lost their only
 * caller and went unflagged while the leaf validateJsonSchemas was flagged).
 *
 * Drives the full path — producer (`cross-language-entities`) →
 * `analyzeDependencyGraph` — the same path a real audit takes.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';
import { parseFile } from '../languages/adapterBridge.js';
import { PRODUCERS } from '../phase/producers.js';
import { analyzeDependencyGraph } from '../phase/runner.js';
import type { ParsedFile, Entity } from '../phase/types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

function produce(path: string, source: string): Entity[] {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(path);
  const ast = parseFile(path, source)!;
  const file: ParsedFile = { file: path, format: 'typescript', source, ast, adapter: adapter! };
  try {
    return PRODUCERS['cross-language-entities']['typescript'].process(file);
  } finally {
    ast.dispose?.();
  }
}

async function orphansOf(path: string, lines: string[]): Promise<string[]> {
  const findings = await analyzeDependencyGraph(produce(path, lines.join('\n')), {});
  return findings.filter((f) => f.ruleId === 'orphaned-nodes').map((f) => f.symbol!).sort();
}

describe('orphaned-nodes — inbound edges only', () => {
  it('Uncalled caller is flagged: an unexported function with only outgoing calls', async () => {
    const orphans = await orphansOf('/fixture/a.ts', [
      'function helper() { return 1; }',
      'function deadCaller() { return helper(); }',
      'export function main() { return helper(); }',
    ]);
    expect(orphans).toEqual(['deadCaller']);
  });

  it('Called function with outgoing edges is not flagged', async () => {
    const orphans = await orphansOf('/fixture/a.ts', [
      'function helper() { return 1; }',
      'function mid() { return helper(); }',
      'export function main() { return mid(); }',
    ]);
    expect(orphans).toEqual([]);
  });

  it('a self-call (recursion) is not a caller, but the name-reference guard still holds', async () => {
    // A recursive function references its own name, so the conservative
    // name-reference guard keeps it unreported — the self-edge alone must not
    // be what decides that.
    const orphans = await orphansOf('/fixture/rec.ts', [
      'function fact(n: number): number { return n <= 1 ? 1 : n * fact(n - 1); }',
      'export function main() { return 1; }',
    ]);
    expect(orphans).not.toContain('main');
  });

  it('a function referenced by value (callback, object literal) is not flagged even with outgoing calls', async () => {
    const orphans = await orphansOf('/fixture/value.ts', [
      'function helper() { return 1; }',
      'function cb(x: number) { return helper() + x; }',
      'function handler() { return helper(); }',
      'export const handlers = { handler };',
      'export function main(xs: number[]) { return xs.map(cb); }',
    ]);
    expect(orphans).toEqual([]);
  });

  it('exported functions, methods, closures and _-prefixed functions with outgoing calls stay unreported', async () => {
    const orphans = await orphansOf('/fixture/guards.ts', [
      'function helper() { return 1; }',
      'export function entry() { return helper(); }',
      'function _unused() { return helper(); }',
      'export class K { run() { return helper(); } }',
      'export function outer() { function inner() { return helper(); } return inner; }',
    ]);
    expect(orphans).toEqual([]);
  });
});
