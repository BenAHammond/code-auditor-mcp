/**
 * error-handling: a `_` error discard is a defect when the code goes on to use
 * the failed call's values; a call whose every result is dropped is an explicit
 * best-effort effect (as errcheck and gosec G104 read it), and a discard with a
 * comment saying why is a decision, not a drop.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { parseOne } from './parseFile.js';
import { fileProducerFor } from './producers.js';
import { goRules } from './rules/goRules.js';
import type { Finding } from './types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** The error-handling findings for one Go file whose `run` body is `body`. */
async function discardFindings(body: string[]): Promise<Finding[]> {
  const content = ['package main', '', 'import ("fmt"; "os"; "strconv")', '', 'func run(dir, s string) int64 {', ...body.map((l) => `\t${l}`), '}', ''].join('\n');
  const parsed = await parseOne({ path: '/app/run.go', content });
  if (!parsed) throw new Error('could not parse run.go');
  const facts: Record<string, unknown[]> = {};
  for (const id of ['error-bindings', 'go-package-bindings'] as const) {
    const producer = fileProducerFor(id, 'go');
    if (!producer) throw new Error(`no ${id} producer for go`);
    facts[id] = producer.process(parsed) as unknown[];
  }
  const rule = goRules.find((r) => r.id === 'error-handling');
  if (!rule) throw new Error('no error-handling rule');
  return rule.analyze({ projectRoot: '/app', facts: facts as never, formats: ['go'], thresholds: {} });
}

describe('error-handling: explicit `_` discards', () => {
  it('explicit discard is not reported', async () => {
    expect(await discardFindings([
      '_, _ = fmt.Fprintf(os.Stdout, "done\\n")',
      '_ = os.RemoveAll(dir)',
      'return 0',
    ])).toEqual([]);
  });

  it('dropped err stays severe', async () => {
    const found = await discardFindings(['v, err := strconv.ParseInt(s, 10, 64)', 'err = nil', 'return v']);
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('severe');
    expect(found[0].message).toBe('Function assigns an error that is never checked, returned, or propagated');
  });

  it('commented discard is still not reported', async () => {
    expect(await discardFindings([
      'n, _ := strconv.ParseInt(s, 10, 64) // a malformed count reads as 0, which the caller treats as none',
      'return n',
    ])).toEqual([]);
  });

  it('does not report a discard with a comment on the line directly above', async () => {
    expect(await discardFindings([
      '// a malformed count reads as 0, which the caller treats as none',
      'n, _ := strconv.ParseInt(s, 10, 64)',
      'return n',
    ])).toEqual([]);
  });

  it('still reports a discard whose same-line `//` is inside a string', async () => {
    expect(await discardFindings([
      'n, _ := strconv.ParseInt("http://x", 10, 64)',
      'return n',
    ])).toHaveLength(1);
  });

  it('still reports a discard whose comment is a TODO or a machine marker, not a reason', async () => {
    for (const comment of ['// TODO: handle the error', '// FIXME', '// want: error-handling']) {
      expect(await discardFindings([`n, _ := strconv.ParseInt(s, 10, 64) ${comment}`, 'return n'])).toHaveLength(1);
    }
  });

  it('reports an unexplained discard and says how to clear it', async () => {
    const found = await discardFindings(['parsed, _ := strconv.ParseInt(s, 10, 64)', 'return parsed']);
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('severe');
    expect(found[0].message).toBe('The error returned by `strconv.ParseInt` is discarded with `_` while its result `parsed` is used, so a failed call goes on with whatever it returned');
    expect(found[0].suggestion).toContain('Check the error before using `parsed`: bind it (`parsed, err := …`)');
    expect(found[0].suggestion).toContain('keep `_` and add a comment on that line saying why');
  });
});
