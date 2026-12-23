/**
 * The three syntax shapes answer alike in every language: a call's receiver
 * and name, a member access's object and property, and a string literal's
 * value. The spec finds nodes through the primitives themselves, so it names
 * no grammar node either.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from './index.js';
import { parseOne } from '../phase/runner.js';
import type { AstFile } from '../phase/types.js';
import type { ASTNode } from './types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

const SOURCES: Record<string, { path: string; content: string }> = {
  typescript: { path: 'k.ts', content: "a.b.c(x);\nf(x);\nconst s = 'abc';\nconst t = `abc`;\nconst u = `a${x}c`;\nconst e = 'a\\'c';\n" },
  go: { path: 'k.go', content: 'package k\n\nfunc k() {\n\ta.b.C(x)\n\tf(x)\n\ts := "abc"\n\tt := `abc`\n\te := "a\\"c"\n\t_, _, _ = s, t, e\n}\n' },
};

const CALL_TARGET = 'call target';

/** The value, or a thrown error naming what was absent. */
function present<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`${what} is absent`);
  return value;
}

/** Parse a source and hand back its file and the text of a node. */
async function parsed(language: string): Promise<{ file: AstFile; text: (n: ASTNode) => string }> {
  const file = (await parseOne(SOURCES[language])) as AstFile;
  return { file, text: (n) => file.adapter.getNodeText(n, file.source) };
}

describe.each(['typescript', 'go'])('%s syntax shapes', (language) => {
  it('a member call gives its receiver and the called name', async () => {
    const { file, text } = await parsed(language);
    const call = file.adapter.findNodes(file.ast, { custom: (n) => text(n).startsWith('a.b.') && file.adapter.callTarget(n) !== null })[0];
    const target = present(file.adapter.callTarget(call), CALL_TARGET);
    expect(text(present(target.receiver, 'receiver'))).toBe('a.b');
    expect(target.name?.toLowerCase()).toBe('c');
  });

  it('a bare call gives no receiver and the called name', async () => {
    const { file, text } = await parsed(language);
    const call = file.adapter.findNodes(file.ast, { custom: (n) => text(n) === 'f(x)' && file.adapter.callTarget(n) !== null })[0];
    const target = present(file.adapter.callTarget(call), CALL_TARGET);
    expect([target.receiver, target.name, text(present(target.callee, 'callee'))]).toEqual([null, 'f', 'f']);
  });

  it('a member access gives its object and property', async () => {
    const { file, text } = await parsed(language);
    const member = file.adapter.findNodes(file.ast, { custom: (n) => text(n) === 'a.b' })[0];
    const access = present(file.adapter.memberAccess(member), 'member access');
    expect(text(access.object)).toBe('a');
    expect(access.property).toBe('b');
  });

  it('plain literals give their value, escapes resolved', async () => {
    const { file, text } = await parsed(language);
    const literals = file.adapter.findNodes(file.ast, { custom: (n) => file.adapter.isStringLiteral(n) });
    const values = literals.map((n) => [text(n), file.adapter.literalStringValue(n)]);
    expect(values.filter(([, v]) => v === 'abc')).toHaveLength(2);
    expect(values.find(([t]) => t.startsWith('"a\\') || t.startsWith("'a\\"))?.[1]).toMatch(/^a['"]c$/);
  });

  it('a non-call and a non-member give null', async () => {
    const { file, text } = await parsed(language);
    const f = file.adapter.findNodes(file.ast, { custom: (n) => text(n) === 'f' })[0];
    expect(file.adapter.callTarget(f)).toBeNull();
    expect(file.adapter.memberAccess(f)).toBeNull();
    expect(file.adapter.literalStringValue(f)).toBeNull();
  });
});

describe('typescript template literals', () => {
  it('a template with a substitution gives null', async () => {
    const { file, text } = await parsed('typescript');
    const template = file.adapter.findNodes(file.ast, { custom: (n) => text(n) === '`a${x}c`' })[0];
    expect(file.adapter.literalStringValue(template)).toBeNull();
  });
});

describe('typescript callee wrapped in await', () => {
  it('`await query<Row>(sql)` gives the callee `query`', async () => {
    const file = (await parseOne({ path: 'w.ts', content: 'async function f() { await query<Row>(sql); await db.find<Row>(sql); }\n' })) as AstFile;
    const calls = file.adapter.findNodes(file.ast, { custom: (n) => file.adapter.callTarget(n) !== null });
    const names = calls.map((c) => present(file.adapter.callTarget(c), CALL_TARGET))
      .map((t) => [t.name, t.receiver ? file.adapter.getNodeText(t.receiver, file.source) : null]);
    expect(names).toEqual([['query', null], ['find', 'db']]);
  });
});

describe('template literals are a TypeScript kind only', () => {
  it('a backtick string is a template in TypeScript; a quoted string and a Go raw string are not', async () => {
    const ts = (await parseOne({ path: 't.ts', content: "const a = `x`; const b = `y ${a}`; const c = 'z';\n" })) as AstFile;
    const go = (await parseOne({ path: 't.go', content: 'package p\nvar a = `x`\nvar c = "z"\n' })) as AstFile;
    const strings = (file: AstFile) => file.adapter.findNodes(file.ast, { custom: (n) => file.adapter.isStringLiteral(n) });
    expect(strings(ts).map((n) => ts.adapter.isTemplateLiteral(n))).toEqual([true, true, false]);
    expect(strings(go).map((n) => go.adapter.isTemplateLiteral(n))).toEqual([false, false]);
  });
});

describe('constructions', () => {
  it('constructedType gives the type a TypeScript `new` builds, and null for a call or a Go node', async () => {
    const ts = (await parseOne({ path: 'n.ts', content: 'const a = new Database(p); const b = new pg.Pool(); f(x);\n' })) as AstFile;
    const go = (await parseOne({ path: 'n.go', content: 'package p\nvar a = T{}\nvar b = f(x)\n' })) as AstFile;
    const built = (file: AstFile) => file.adapter.findNodes(file.ast, { custom: (n) => file.adapter.constructedType(n) !== null })
      .map((n) => file.adapter.getNodeText(present(file.adapter.constructedType(n), 'constructed type'), file.source));
    expect(built(ts)).toEqual(['Database', 'pg.Pool']);
    expect(built(go)).toEqual([]);
  });
});

describe('object keys', () => {
  /** Every object literal's keys in a file, in source order. */
  async function keysIn(path: string, content: string): Promise<string[][]> {
    const file = (await parseOne({ path, content })) as AstFile;
    return file.adapter.findNodes(file.ast, { custom: (n) => file.adapter.objectKeys(n) !== null })
      .map((n) => present(file.adapter.objectKeys(n), 'object keys'));
  }

  it('reads shorthand, named, string and method keys in TypeScript and skips computed keys and spreads', async () => {
    expect(await keysIn('o.ts', 'f({ model, env: e, "q": 1, [k]: 2, ...rest, go() {} });\n')).toEqual([['model', 'env', 'q', 'go']]);
  });

  it('reads a Go keyed composite literal and gives a positional one no keys', async () => {
    expect(await keysIn('o.go', 'package p\nvar x = Opts{Model: m, Env: e}\nvar y = []int{1, 2}\n')).toEqual([['Model', 'Env'], []]);
  });

  it('reads named and string-keyed Lua table fields and skips positional ones', async () => {
    expect(await keysIn('o.lua', 'local x = { model = m, env = e, 3, ["k"] = 1 }\n')).toEqual([['model', 'env', 'k']]);
  });

  it('is null for a call, a member access and a string', async () => {
    expect(await keysIn('o.ts', "f(a.b, 'x');\n")).toEqual([]);
  });
});
