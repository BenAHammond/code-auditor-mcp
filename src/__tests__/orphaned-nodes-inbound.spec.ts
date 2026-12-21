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
import type { ParsedFile } from '../phase/types.js';
import type { Entity } from '../facts/entities.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

function produce(path: string, source: string): Entity[] {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(path);
  const ast = parseFile(path, source)!;
  const format = path.endsWith('.tsx') ? 'tsx' : path.endsWith('.js') ? 'javascript' : 'typescript';
  const file: ParsedFile = { file: path, format, source, ast, adapter: adapter! };
  try {
    return PRODUCERS['cross-language-entities'][format].process(file);
  } finally {
    ast.dispose?.();
  }
}

async function orphansOf(path: string, lines: string[]): Promise<string[]> {
  const findings = await analyzeDependencyGraph(produce(path, lines.join('\n')), {});
  return findings.filter((f) => f.ruleId === 'orphaned-nodes').map((f) => f.symbol!).sort();
}

/** The shared leaf every fixture's functions call. */
const HELPER = 'function helper() { return 1; }';

describe('orphaned-nodes — inbound edges only', () => {
  it('Uncalled caller is flagged: an unexported function with only outgoing calls', async () => {
    const orphans = await orphansOf('/fixture/a.ts', [
      HELPER,
      'function deadCaller() { return helper(); }',
      'export function main() { return helper(); }',
    ]);
    expect(orphans).toEqual(['deadCaller']);
  });

  it('Called function with outgoing edges is not flagged', async () => {
    const orphans = await orphansOf('/fixture/a.ts', [
      HELPER,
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
      HELPER,
      'function cb(x: number) { return helper() + x; }',
      'function handler() { return helper(); }',
      'export const handlers = { handler };',
      'export function main(xs: number[]) { return xs.map(cb); }',
    ]);
    expect(orphans).toEqual([]);
  });

  it('exported functions, methods, closures and _-prefixed functions with outgoing calls stay unreported', async () => {
    const orphans = await orphansOf('/fixture/guards.ts', [
      HELPER,
      'export function entry() { return helper(); }',
      'function _unused() { return helper(); }',
      'export class K { run() { return helper(); } }',
      'export function outer() { function inner() { return helper(); } return inner; }',
    ]);
    expect(orphans).toEqual([]);
  });

  // Value-reference forms found on the blitz/knex corpora: each function below
  // has outgoing calls and no call edge INTO it, and is live only through the
  // value position shown. Each must stay unreported.
  it.each([
    ['export default', '/fixture/page.ts', ['const LoginPage = () => helper();', 'export default LoginPage;']],
    ['export clause', '/fixture/cmd.ts', ['const consoleREPL = async () => helper();', 'export { consoleREPL };']],
    ['module.exports', '/fixture/batch.js', ['function batchInsert() { return helper(); }', 'module.exports = batchInsert;']],
    ['logical-or operand', '/fixture/wrap.ts', ['function wrapEscape() { return helper(); }', 'export function make(c: any) { return c.wrap || wrapEscape; }']],
    ['JSX attribute value', '/fixture/app.tsx', ['function Fallback() { return helper(); }', 'export function App() { return <Boundary FallbackComponent={Fallback} />; }']],
  ])('a function referenced only via %s is not flagged', async (_form, path, lines) => {
    const orphans = await orphansOf(path, [HELPER, ...lines]);
    expect(orphans).toEqual([]);
  });

  it('a declaration name alone is not a reference to itself', async () => {
    const orphans = await orphansOf('/fixture/decl.ts', [
      HELPER,
      'const deadArrow = () => helper();',
      'function deadFn() { return helper(); }',
      'export function main() { return helper(); }',
    ]);
    expect(orphans).toEqual(['deadArrow', 'deadFn']);
  });
});
