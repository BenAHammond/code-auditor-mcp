/**
 * declaredFunctionCalls — the one call list behind the function index, the
 * code index and the scanner: what a function calls, less what it calls
 * through its own values.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { parseOne } from './runner.js';
import { buildImportMap } from '../utils/dependencyExtractor.js';
import { declaredFunctionCalls } from './localCallees.js';
import type { ASTNode } from '../languages/types.js';

/** The callees of the named top-level function in `content`. */
async function calleesOf(path: string, content: string, fn: string): Promise<string[]> {
  const file = (await parseOne({ path, content }))!;
  const importMap = buildImportMap(file.ast, file.source);
  const [target] = file.adapter.findNodes(file.ast, {
    custom: (n: ASTNode) => /^(function_declaration|method_declaration)$/.test(n.type)
      && (n.children ?? []).some((c) => /identifier$/.test(c.type) && file.source.slice(c.range[0], c.range[1]) === fn),
  });
  return declaredFunctionCalls(target, file.source, importMap).map((c) => c.callee);
}

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('declaredFunctionCalls', () => {
  it('drops a Go call through a local or a parameter', async () => {
    const src = `package p

import (
	"context"
	"os"
	"os/signal"
)

func cancel() {}

func Serve(stop context.CancelFunc) {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	stop()
	<-ctx.Done()
}
`;
    const callees = await calleesOf('/p/serve.go', src, 'Serve');
    expect(callees).not.toContain('cancel');
    expect(callees).not.toContain('stop');
    expect(callees).toContain('signal.NotifyContext');
  });

  it('keeps a Go call of a declared function', async () => {
    const src = `package p

func cancel() {}

func Halt() { cancel() }
`;
    expect(await calleesOf('/p/halt.go', src, 'Halt')).toContain('cancel');
  });

  it('marks a TS method of a call result, and keeps this.method bare', async () => {
    const src = `
function run(cmd: string): void {}
class Store {
  helper(): void {}
  async save(db: any, id: string): Promise<void> {
    await db.prepare('UPDATE t SET a = 1 WHERE id = ?').bind(id).run();
    this.helper();
    run('ls');
  }
}
export async function touch(db: any): Promise<void> {
  await db.prepare('SELECT 1').run();
  run('ls');
}
`;
    const callees = await calleesOf('/p/store.ts', src, 'touch');
    expect(callees).toContain('().run');
    expect(callees).toContain('db.prepare');
    expect(callees.filter((c) => c === 'run')).toHaveLength(1); // the declared run('ls') only
  });

  it('drops a TS call through a local function value', async () => {
    const src = `
function retry(): void {}
export function main(): void {
  const retry = () => {};
  retry();
}
`;
    expect(await calleesOf('/p/main.ts', src, 'main')).not.toContain('retry');
  });
});
