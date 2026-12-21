/**
 * orphaned-nodes and Go's runtime entry points: the runtime calls `func main()`
 * only in package main, and every `func init()` in any package. A `main` in a
 * library package is an ordinary function, so nothing calling it makes it dead.
 * Runs the real Go entity producer and the dependency-graph rule in memory.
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

/** The cross-language entities the Go producer emits for one file. */
function produce(path: string, source: string): Entity[] {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(path);
  const ast = parseFile(path, source);
  if (!ast || !adapter) throw new Error(`no parse for ${path}`);
  const file = { file: path, format: 'go', source, ast, adapter } as ParsedFile;
  try {
    return PRODUCERS['cross-language-entities'].go.process(file);
  } finally {
    ast.dispose?.();
  }
}

/** `file:symbol` for every orphaned-nodes finding over the given Go files. */
async function orphans(files: Record<string, string>): Promise<string[]> {
  const entities = Object.entries(files).flatMap(([p, src]) => produce(p, src));
  const findings = await analyzeDependencyGraph(entities, {});
  return findings.filter((f) => f.ruleId === 'orphaned-nodes').map((f) => `${f.file}:${f.symbol}`).sort();
}

const LIB = [
  '// Package lib holds helpers.',
  'package lib',
  '',
  '// Name returns the name.',
  'func Name() string { return "lib" }',
  '',
  'func main() { println("never run") }',
  '',
  'func init() { println("runs at start") }',
].join('\n');

const APP = [
  '// Command app prints the name.',
  'package main',
  '',
  'import "example.com/p/lib"',
  '',
  'func main() { println(lib.Name()) }',
].join('\n');

describe('orphaned-nodes: Go main is a runtime entry only in package main', () => {
  it('reports an uncalled main in a library package', async () => {
    expect(await orphans({ '/fx/lib/lib.go': LIB, '/fx/cmd/app/main.go': APP })).toContain('/fx/lib/lib.go:main');
  });

  it('keeps main in package main exempt', async () => {
    expect(await orphans({ '/fx/lib/lib.go': LIB, '/fx/cmd/app/main.go': APP })).not.toContain('/fx/cmd/app/main.go:main');
  });

  it('keeps init exempt in a library package', async () => {
    expect(await orphans({ '/fx/lib/lib.go': LIB, '/fx/cmd/app/main.go': APP })).not.toContain('/fx/lib/lib.go:init');
  });
});
