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
    const target = present(file.adapter.callTarget(call), 'call target');
    expect(text(present(target.receiver, 'receiver'))).toBe('a.b');
    expect(target.name?.toLowerCase()).toBe('c');
  });

  it('a bare call gives no receiver and the called name', async () => {
    const { file, text } = await parsed(language);
    const call = file.adapter.findNodes(file.ast, { custom: (n) => text(n) === 'f(x)' && file.adapter.callTarget(n) !== null })[0];
    expect(file.adapter.callTarget(call)).toEqual({ receiver: null, name: 'f' });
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
