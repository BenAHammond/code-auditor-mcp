/** error-handling: a `_` error discard with a comment saying why is a decision, not a drop. */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { parseOne } from './runner.js';
import { fileProducerFor } from './producers.js';
import { goRules } from './rules/goRules.js';
import type { Finding } from './types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** The error-handling findings for one Go file whose `run` body is `body`. */
async function discardFindings(body: string[]): Promise<Finding[]> {
  const content = ['package main', '', 'import ("os"; "strconv")', '', 'func run(dir, s string) int64 {', ...body.map((l) => `\t${l}`), '}', ''].join('\n');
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
  it('does not report a discard with a comment on the same line saying why', async () => {
    expect(await discardFindings([
      '_ = os.RemoveAll(dir) // best effort: the caller already gets the original error',
      'return 0',
    ])).toEqual([]);
  });

  it('does not report a discard with a comment on the line directly above', async () => {
    expect(await discardFindings([
      '// best effort: the caller already gets the original error',
      '_ = os.RemoveAll(dir)',
      'return 0',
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
    expect(found[0].message).toBe('The error returned by `strconv.ParseInt` is discarded with `_`');
    expect(found[0].suggestion).toContain('Handle or return the error');
    expect(found[0].suggestion).toContain('keep `_` and add a comment on that line saying why');
  });
});
