/**
 * callDischarges: a consequent counts only when it is called on the value the
 * antecedent's call bound — in Go and in TypeScript.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../index.js';
import { TreeSitterGoAdapter } from '../go/GoAdapter.js';
import { TreeSitterTypeScriptAdapter } from '../typescript/TreeSitterTypeScriptAdapter.js';
import { walkAST } from '../adapterBridge.js';
import { extractFunctionCalls } from '../dependencyExtractor.js';
import { callDischarges } from './callDischarges.js';
import { GO_FUNCTION_ROW_SYNTAX } from '../go/functionRowSyntax.js';
import { TS_FUNCTION_ROW_SYNTAX } from '../typescript/functionRowSyntax.js';
import type { ASTNode } from '../types.js';

beforeAll(async () => { initializeLanguages(); await initParsers(); });

async function pairsOf(adapter: { parse(f: string, s: string): Promise<{ root: ASTNode }> }, file: string, source: string, imported: string[] = []) {
  const ast = await adapter.parse(file, source);
  let fn: ASTNode | undefined;
  walkAST(ast.root, (n) => { if (!fn && /^(function_declaration|method_declaration)$/.test(n.type)) fn = n; });
  const syntax = file.endsWith('.go') ? GO_FUNCTION_ROW_SYNTAX : TS_FUNCTION_ROW_SYNTAX;
  if (!fn) throw new Error(`no function in ${file}`);
  return callDischarges(fn, source, extractFunctionCalls(fn, source, new Map()), new Set(imported), syntax);
}

describe('callDischarges', () => {
  it('Go: a method called on the bound result discharges the antecedent', async () => {
    const src = 'package p\nfunc Save() error {\n\ttx, _ := Begin()\n\treturn tx.Commit()\n}\n';
    expect(await pairsOf(new TreeSitterGoAdapter(), 'a.go', src)).toEqual([['Begin', 'tx.Commit']]);
  });

  it('Go: a package call reading the result (errors.Is) discharges nothing', async () => {
    const src = 'package p\nfunc Load(b []byte) error {\n\t_, err := decode(b)\n\tif errors.Is(err, ErrX) {\n\t\treturn nil\n\t}\n\treturn err\n}\n';
    expect(await pairsOf(new TreeSitterGoAdapter(), 'a.go', src, ['errors'])).toEqual([]);
  });

  it('Go: a lock beside a pure helper discharges nothing', async () => {
    const src = 'package p\nfunc (s *S) Get(a, b string) int {\n\ts.mu.Lock()\n\tdefer s.mu.Unlock()\n\treturn s.m[key(a, b)]\n}\n';
    expect(await pairsOf(new TreeSitterGoAdapter(), 'a.go', src)).toEqual([]);
  });

  it('TS: an awaited, destructured result discharges by the bound name', async () => {
    const src = 'async function save() {\n  const { tx } = await begin();\n  await tx.commit();\n}\n';
    expect(await pairsOf(new TreeSitterTypeScriptAdapter(), 'a.ts', src)).toEqual([['begin', 'tx.commit']]);
  });
});
