/**
 * Which string literals the duplicate-string rule counts, by language: Go by
 * goconst's positions, TypeScript everywhere (sonarjs no-duplicate-string).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../index.js';
import { parseOne } from '../../phase/runner.js';
import { extractStringLiterals } from '../../phase/stringLiterals.js';

/** Literal text -> isUncountedPosition, for one file. */
async function positions(path: string, content: string): Promise<Map<string, boolean[]>> {
  const file = (await parseOne({ path, content }))!;
  const out = new Map<string, boolean[]>();
  for (const lit of extractStringLiterals(file)) {
    out.set(lit.value, [...(out.get(lit.value) ?? []), lit.isUncountedPosition]);
  }
  return out;
}

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('counted literal positions', () => {
  it('Go: goconst positions count; call arguments and + operands do not', async () => {
    const p = await positions('/p/a.go', `package p

import "errors"

var labels = []string{"in-list"}

func f(s string) (string, error) {
	x := "assigned"
	if s == "compared" {
		return "returned", errors.New("call-arg")
	}
	switch s {
	case "cased":
	}
	return "lhs" + s, nil
}
`);
    for (const counted of ['"in-list"', '"assigned"', '"compared"', '"returned"', '"cased"']) {
      expect(p.get(counted), counted).toEqual([false]);
    }
    expect(p.get('"call-arg"')).toEqual([true]);
    expect(p.get('"lhs"')).toEqual([true]);
  });

  it('TypeScript: every position counts, call arguments included', async () => {
    const p = await positions('/p/a.ts', `
export function f(s: string): string {
  if (s === 'compared') throw new Error('call-arg');
  return 'lhs' + s;
}
`);
    expect(p.get("'call-arg'")).toEqual([false]);
    expect(p.get("'lhs'")).toEqual([false]);
    expect(p.get("'compared'")).toEqual([false]);
  });
});
