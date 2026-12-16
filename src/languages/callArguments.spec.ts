/**
 * `LanguageAdapter.callArguments`: every language returns a call's arguments
 * the same way, and a comment inside the list is never one of them. A reader
 * that took `db.ExecContext(ctx, /* note *\/ query)`'s comment for its SQL
 * missed the injection in `query`.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from './index.js';
import { parseFile } from './adapterBridge.js';
import type { ASTNode } from './types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** The argument texts of the first call of `type` in a parsed file. */
function argumentsOf(file: string, code: string, type: string): string[] {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(file)!;
  const ast = parseFile(file, code)!;
  let call: ASTNode | null = null;
  const visit = (n: ASTNode): void => {
    if (call) return;
    if (n.type === type) { call = n; return; }
    for (const c of n.children ?? []) visit(c);
  };
  visit(ast.root);
  expect(call).not.toBeNull();
  return adapter.callArguments(call!).map((a) => adapter.getNodeText(a, code));
}

describe('callArguments', () => {
  it('Go: skips line and block comments', () => {
    const code = `package p
func f() {
	db.QueryRowContext(ctx,
		// a note
		q, /* another */ 7,
	)
}
`;
    expect(argumentsOf('a.go', code, 'call_expression')).toEqual(['ctx', 'q', '7']);
  });

  it('TypeScript: skips comments in a call and a new expression', () => {
    expect(argumentsOf('a.ts', `pool.query(/* note */ sql, // why\n  [id]);`, 'call_expression')).toEqual(['sql', '[id]']);
    expect(argumentsOf('a.ts', `new Pool(/* note */ cfg);`, 'new_expression')).toEqual(['cfg']);
  });

  it('Lua: skips comments', () => {
    expect(argumentsOf('a.lua', `db:exec(--[[ note ]] sql, id)`, 'function_call')).toEqual(['sql', 'id']);
  });

  it('is empty for a node that is not a call', () => {
    const adapter = LanguageRegistry.getInstance().getAdapterForFile('a.ts')!;
    const ast = parseFile('a.ts', 'const x = 1;')!;
    expect(adapter.callArguments(ast.root)).toEqual([]);
  });
});
