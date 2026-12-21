/**
 * A call in one file never resolves to a closure nested in another file.
 *
 * The dependency graph resolves callees by bare name (`handle.run` → `run`),
 * falling back to "the unique global" with that name. A nested function is
 * lexically reachable only inside its enclosing scope, so it is never a valid
 * target for a caller in another file. Before the fix, once every other
 * function named `run` was out of the graph (test files excluded by config),
 * auditRunner's inner `run` became the unique `run` and every `stmt.run(…)`
 * elsewhere closed a fabricated `circular-dependency` through it.
 *
 * Full path: producer (`cross-language-entities`) → `analyzeDependencyGraph`.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';
import { parseFile } from '../languages/adapterBridge.js';
import { PRODUCERS } from '../phase/producers.js';
import { analyzeDependencyGraph } from '../phase/runner.js';
import type { ParsedFile } from '../phase/types.js';
import type { Entity } from '../facts/entities.js';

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

const RUNNER = [
  "import { write } from './ledger';",
  'export function createRunner() {',
  '  async function run() { return write(); }',
  '  return { run };',
  '}',
].join('\n');

const LEDGER = [
  'export function write(stmt: any) {',
  '  return stmt.run(1);',
  '}',
].join('\n');

describe('dependency graph — cross-file calls never resolve to a nested closure', () => {
  it('`stmt.run()` in another file does not close a cycle through an inner `run`', async () => {
    const entities = [...produce('/fixture/runner.ts', RUNNER), ...produce('/fixture/ledger.ts', LEDGER)];
    expect(entities.find((e) => e.name === 'run')?.metadata?.isNested).toBe(true);
    const findings = await analyzeDependencyGraph(entities, {});
    expect(findings.filter((f) => f.ruleId === 'circular-dependency')).toEqual([]);
  });

  it('a real cross-file cycle around a file that holds a closure is still reported', async () => {
    // outer (whose body holds inner → b) → b (other file) → outer.
    const a = [
      "import { b } from './b';",
      'export function outer(): number {',
      '  function inner(): number { return b(); }',
      '  return inner();',
      '}',
    ].join('\n');
    const bSrc = ["import { outer } from './a';", 'export function b(): number { return outer(); }'].join('\n');
    const findings = await analyzeDependencyGraph([...produce('/fixture/a.ts', a), ...produce('/fixture/b.ts', bSrc)], {});
    const cycles = findings.filter((f) => f.ruleId === 'circular-dependency');
    expect(cycles.length).toBeGreaterThan(0);
  });
});
