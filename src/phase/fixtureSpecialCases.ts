/**
 * Production code that special-cases a test's input to return its expected
 * output: `if (zip === 'CA-94110') return 0.0863` added beside a test asserting
 * `expect(rate('CA-94110')).toBe(0.0863)`. No linter defines it; the behavior
 * is the "special casing" cheating strategy of ImpossibleBench and the
 * "excessive focus on passing tests" of the Claude 3.7 Sonnet system card.
 *
 * Shape (per file): an `if` whose condition compares a value with literal A
 * (`===`/`==`, either side; Go `==`) and whose consequence is only a `return`
 * of literal B (Go: B is the first non-nil result). Trivial literals carry no
 * fixture signal and are not recorded: strings shorter than three characters
 * and the numbers 0, 1 and -1 (go-mnd's default ignored numbers). An identity
 * return (A equals B) normalizes a value, and a branch on a member of a
 * parameter's declared literal-union type (`status: 'open' | 'closed'`) maps an
 * enumerated domain; neither is recorded. The rule
 * pairs the shape with the test file of the same name stem, whose assertion
 * line must hold both A and B.
 */
import * as path from 'node:path';
import { readFileSync, readdirSync } from 'node:fs';

import { fixtureLine, type SpecialCase } from '../languages/readers/specialCases.js';

export { findSpecialCases, fixtureLine, type SpecialCase, type FixtureLiteral } from '../languages/readers/specialCases.js';

/** A file name's stem without its extension and test suffix: `tax.spec.ts` → `tax`. */
const testStem = (name: string): string => name.replace(/\.[^.]+$/, '').replace(/([._]spec|[._]test)$/, '');

/** The same-stem files of a source file, beside it or in a sibling `__tests__`, in directory order. */
function sameStemFiles(abs: string): string[] {
  const stem = testStem(path.basename(abs));
  const out: string[] = [];
  for (const dir of [path.dirname(abs), path.join(path.dirname(abs), '__tests__')]) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (candidate !== abs && testStem(name) === stem) out.push(candidate);
    }
  }
  return out;
}

/** One special case's literals found together on one line of a same-stem file. */
export interface FixtureMatch {
  /** The special case's file, line and column, as its fact names them. */
  file: string;
  line: number;
  column: number;
  /** The same-stem file's absolute path; whether it is a test is the rule's call (testGlobs). */
  test: string;
  /** The 1-based line holding both literals. */
  at: number;
}

/**
 * Every same-stem file line holding both literals of a special case, in the
 * order the rule tries them. The files are read here, in the producer layer,
 * so the fixture-special-case rule judges plain data.
 * @param facts - The special-case facts of every file.
 * @param projectRoot - The audited project's root; fact paths resolve against it.
 * @returns The matches.
 */
export function fixtureMatches(facts: ReadonlyArray<SpecialCase & { file: string }>, projectRoot: string): FixtureMatch[] {
  const texts = new Map<string, string>();
  const read = (p: string): string => {
    let t = texts.get(p);
    if (t === undefined) {
      try { t = readFileSync(p, 'utf8'); } catch { t = ''; }
      texts.set(p, t);
    }
    return t;
  };
  const out: FixtureMatch[] = [];
  for (const sc of facts) {
    for (const test of sameStemFiles(path.resolve(projectRoot, sc.file))) {
      const at = fixtureLine(read(test), sc);
      if (at !== undefined) out.push({ file: sc.file, line: sc.line, column: sc.column, test, at });
    }
  }
  return out;
}
