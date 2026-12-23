/**
 * `declaredBindings` is the seam the binding environment reads a file's own
 * declarations through (imports come from `extractImports`). Each adapter
 * answers for its grammar: TypeScript names variables, destructured names,
 * parameters, fields, functions, classes and types; Go and Lua name their
 * function declarations.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from './index.js';
import { parseOne } from '../phase/runner.js';
import type { AstFile } from '../phase/types.js';
import { buildBindingEnv, classifyRootIdentifier, extractInterfaceFields } from './provenance/receiverRoot.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** Each declared name with its binding kind and whether it sits in a function scope. */
async function declared(path: string, content: string): Promise<string[]> {
  const file = (await parseOne({ path, content })) as AstFile;
  return file.adapter.declaredBindings(file.ast, file.source)
    .map(({ name, binding }) => `${name}:${binding.kind}:${binding.scope === 0 ? 'file' : 'fn'}`);
}

describe('declaredBindings', () => {
  it('TypeScript names its value and type declarations with their scopes', async () => {
    const code = `const db = new Database(path);
interface Env { DB: string }
class Repo { pool = makePool(); }
function run(id: string) { const row = db.get(id); return row; }
`;
    expect(await declared('k.ts', code)).toEqual([
      'db:variable:file', 'Env:type:file', 'Repo:class:file',
      'pool:field:file', 'run:function:file', 'id:parameter:fn', 'row:variable:fn',
    ]);
  });

  it('a TypeScript initializer is kept as a value descriptor', async () => {
    const file = (await parseOne({ path: 'v.ts', content: 'const db = new Database(path);\n' })) as AstFile;
    const [db] = file.adapter.declaredBindings(file.ast, file.source);
    expect(db.binding.value).toEqual({ kind: 'new', ctorName: 'Database' });
  });

  it('Go names its function declarations at file scope', async () => {
    const code = 'package k\n\nfunc load() int { return 1 }\n\nfunc (r *Repo) Get() {}\n\nvar x = 1\n';
    expect(await declared('k.go', code)).toEqual(['load:function:file']);
  });

  it('Lua names its function declarations, scoped to an enclosing one', async () => {
    // A leading line: scope is the enclosing function's start offset, and 0 means file level.
    const code = '-- k\nfunction outer()\n  function inner() end\nend\n';
    expect(await declared('k.lua', code)).toEqual(['outer:function:file', 'inner:function:fn']);
  });
});

/** Each destructured name with the value it is bound to. */
async function destructured(content: string): Promise<Record<string, unknown>> {
  const file = (await parseOne({ path: 'd.ts', content })) as AstFile;
  return Object.fromEntries(file.adapter.declaredBindings(file.ast, file.source).map(({ name, binding }) => [name, binding.value]));
}

describe('declaredBindings: a destructuring declarator binds each name it introduces', () => {
  it('shorthand and renamed names bind', async () => {
    expect(await destructured('const { a, b: c } = load;\n')).toEqual({
      a: { kind: 'member', root: 'load', path: ['a'] },
      c: { kind: 'member', root: 'load', path: ['b'] },
    });
  });

  it('nested and defaulted names bind', async () => {
    expect(await destructured("const { env: { DB }, mode = 'x' } = ctx;\n")).toEqual({
      DB: { kind: 'member', root: 'ctx', path: ['env', 'DB'] },
      mode: { kind: 'member', root: 'ctx', path: ['mode'] },
    });
  });

  it('a name destructured from a call is bound with an unknown value', async () => {
    expect(await destructured('const { a } = load();\nconst [x, y] = pair;\n')).toEqual({
      a: { kind: 'other' }, x: { kind: 'other' }, y: { kind: 'other' },
    });
  });

  it('a destructured handle is classified as a database receiver', async () => {
    const content = `import type { Pool } from 'pg';
interface Ctx { db: Pool }
export function run(ctx: Ctx, ids: string[]) {
  const { db } = ctx;
  return ids.map((id) => db.query('SELECT 1 FROM t WHERE id = $1', [id]));
}
`;
    const file = (await parseOne({ path: 'h.ts', content })) as AstFile;
    const env = {
      provenance: new Map(),
      bindings: buildBindingEnv(file.ast, file.adapter, file.source),
      interfaceFields: extractInterfaceFields(file.ast, file.adapter, file.source),
      adapter: file.adapter,
      sourceCode: file.source,
    };
    // As \`ctx.db\` is: before, \`db\` had no binding and read as an ambient global (not-handle).
    expect(classifyRootIdentifier('db', env)).toBe('handle');
  });
});
