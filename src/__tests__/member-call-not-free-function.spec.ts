/**
 * A member call never resolves to a free function declared in another file.
 *
 * The dependency graph resolves callees by their last segment, so before the
 * fix `client.conversations.history()` in b.ts was taken as a call to the
 * unrelated module-level `function history()` in a.ts — both as a call edge and
 * as a name reference — and the real orphan `history` was never reported
 * (openstatus `packages/tinybird/src/audit-log/examples.ts`).
 *
 * What must still resolve: a call through the defining module's namespace
 * binding (`import * as ns`, `const ns = require(…)`), and same-file calls.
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
  const format = path.endsWith('.go') ? 'go' : path.endsWith('.js') ? 'javascript' : 'typescript';
  const ast = parseFile(path, source)!;
  const file: ParsedFile = { file: path, format, source, ast, adapter: adapter! } as ParsedFile;
  try {
    return PRODUCERS['cross-language-entities'][format].process(file);
  } finally {
    ast.dispose?.();
  }
}

async function orphans(files: Record<string, string>): Promise<string[]> {
  const entities = Object.entries(files).flatMap(([p, src]) => produce(p, src));
  const findings = await analyzeDependencyGraph(entities, {});
  return findings.filter((f) => f.ruleId === 'orphaned-nodes').map((f) => `${f.file}:${f.symbol}`);
}

const A = ['function history() {', '  return [];', '}', 'export const keep = 1;'].join('\n');

describe('dependency graph — a member call is not a call to a same-named free function in another file', () => {
  it('reports history in a.ts as orphaned when b.ts only calls client.conversations.history()', async () => {
    const b = [
      "import { client } from './client';",
      'export async function readChannel() {',
      '  return client.conversations.history({ channel: "c" });',
      '}',
    ].join('\n');
    expect(await orphans({ '/fx/a.ts': A, '/fx/b.ts': b })).toContain('/fx/a.ts:history');
    // Same when the caller sits in another directory (the global fallback).
    expect(await orphans({ '/fx/lib/a.ts': A, '/fx/app/b.ts': b })).toContain('/fx/lib/a.ts:history');
  });

  it('a bare call from another file still reaches it', async () => {
    const b = ['export function go() {', '  return history();', '}'].join('\n');
    expect(await orphans({ '/fx/a.ts': A, '/fx/b.ts': b })).not.toContain('/fx/a.ts:history');
  });

  it('a call through a namespace import still resolves (edge and reference)', async () => {
    const a = ['export function history() { return []; }'].join('\n');
    const b = ["import * as audit from './a';", 'export function go() { return audit.history(); }'].join('\n');
    const entities = [...produce('/fx/a.ts', a), ...produce('/fx/b.ts', b)];
    expect(entities.find((e) => e.file === '/fx/b.ts')?.metadata?.namespaceImports).toEqual(['audit']);
    // A non-exported target makes the reference observable through orphans.
    expect(await orphans({ '/fx/a.ts': A, '/fx/b.ts': b })).not.toContain('/fx/a.ts:history');
  });

  it('a call through a require() binding still resolves', async () => {
    const b = ["const audit = require('./a');", 'function go() { return audit.history(); }', 'module.exports = { go };'].join('\n');
    expect(await orphans({ '/fx/a.js': A, '/fx/b.js': b })).not.toContain('/fx/a.js:history');
  });

  it('a member call no longer closes a cross-file cycle through a free function; a namespace call still does', async () => {
    const a = ["import { b } from './b';", 'export function run() { return b(); }'].join('\n');
    const viaMember = ["import { run as _r } from './a';", 'export function b(stmt: any) { return stmt.run(); }'].join('\n');
    const memberFindings = await analyzeDependencyGraph([...produce('/fx/a.ts', a), ...produce('/fx/b.ts', viaMember)], {});
    expect(memberFindings.filter((f) => f.ruleId === 'circular-dependency')).toEqual([]);

    const viaNs = ["import * as mod from './a';", 'export function b() { return mod.run(); }'].join('\n');
    const nsFindings = await analyzeDependencyGraph([...produce('/fx/a.ts', a), ...produce('/fx/b.ts', viaNs)], {});
    expect(nsFindings.filter((f) => f.ruleId === 'circular-dependency').length).toBeGreaterThan(0);
  });

  it('Go: package names are namespace bindings, so pkg.Func() still resolves', async () => {
    const src = [
      'package main',
      'import (',
      '  "fmt"',
      '  yaml "gopkg.in/yaml.v3"',
      '  "github.com/x/go-thing/v2"',
      ')',
      'func main() { fmt.Println(yaml.Marshal, thing.Do) }',
    ].join('\n');
    const ns = produce('/fx/main.go', src)[0]?.metadata?.namespaceImports ?? [];
    expect(ns).toEqual(expect.arrayContaining(['fmt', 'yaml', 'thing']));
  });
});
