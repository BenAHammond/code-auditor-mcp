/**
 * TypeScript class methods are function-index rows carrying their class, and
 * the run's call graph follows `this.method()` to the method of that class only.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { parseOne } from './parseFile.js';
import { fileProducerFor } from './producers.js';
import { buildRunCallGraph } from './runCallGraph.js';
import type { FunctionIndexFact } from '../facts/functionIndex.js';

async function indexOf(path: string, content: string): Promise<FunctionIndexFact[]> {
  const file = (await parseOne({ path, content }))!;
  return fileProducerFor('function-index', 'typescript')!.process(file) as FunctionIndexFact[];
}

const SERVICE = [
  'export class Svc {',
  '  async all(ids: string[]) { for (const id of ids) await this.one(id); }',
  '  async one(id: string) { return this.db.query("SELECT 1 WHERE id = $1", [id]); }',
  '  #secret() { return 1; }',
  '}',
  'class Other {',
  '  one() { return 2; }',
  '}',
  'const shape = { one() { return 3; } };',
].join('\n');

describe('TypeScript class methods in the function index', () => {
  beforeAll(async () => { initializeLanguages(); await initParsers(); });

  it('rows each class method with its class and its own calls, not as a module export', async () => {
    const rows = await indexOf('/p/svc.ts', SERVICE);
    expect(rows.map((r) => [r.name, r.receiver?.type, r.isExported, r.functionCalls])).toEqual([
      ['all', 'Svc', false, ['one']],
      ['one', 'Svc', false, ['db.query']],
      ['#secret', 'Svc', false, []],
      ['one', 'Other', false, []],
    ]);
  });

  it('follows this.one() to its own class, not another class with a method of that name', async () => {
    const graph = buildRunCallGraph(await indexOf('/p/svc.ts', SERVICE));
    const at = new Map(graph.functions.map((f) => [f.id, `${f.name}@${f.lineNumber}`]));
    expect(graph.callEdges.map((e) => `${at.get(e.fromId)} -> ${at.get(e.toId)}`)).toEqual(['all@2 -> one@3']);
  });

  it('does not resolve a call from outside the class to a method by its name', async () => {
    const rows = await indexOf('/p/use.ts', 'export function run(s: any) { return s.one(1); }\nclass Svc { one(x: number) { return x; } }');
    expect(buildRunCallGraph(rows).callEdges).toEqual([]);
  });
});
