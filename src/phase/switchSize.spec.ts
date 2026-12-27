/** switch-size: the finding gives the case count, the limit, and what to do. */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { parseOne } from './parseFile.js';
import { fileProducerFor } from './producers.js';
import { solidRules } from './rules/solid.js';
import type { Finding } from './types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** A Go function holding one switch with `cases` value cases plus a default. */
function goSwitch(cases: number, typeSwitch = false): string {
  const clauses = Array.from({ length: cases }, (_, i) =>
    typeSwitch ? `\tcase T${i}:\n\t\treturn ${i}` : `\tcase "k${i}":\n\t\treturn "v${i}"`,
  ).join('\n');
  const types = typeSwitch ? Array.from({ length: cases }, (_, i) => `type T${i} struct{}`).join('\n') + '\n' : '';
  const head = typeSwitch ? 'func pick(x any) int {\n\tswitch x.(type) {' : 'func pick(x string) string {\n\tswitch x {';
  const fallback = typeSwitch ? '\tdefault:\n\t\treturn -1' : '\tdefault:\n\t\treturn ""';
  return `package main\n\n${types}${head}\n${clauses}\n${fallback}\n\t}\n}\n`;
}

/** The switch-size findings for one Go file. */
async function switchFindings(content: string): Promise<Finding[]> {
  const parsed = await parseOne({ path: '/app/pick.go', content });
  if (!parsed) throw new Error('could not parse pick.go');
  const producer = fileProducerFor('switches', 'go');
  if (!producer) throw new Error('no switches producer for go');
  const switches = producer.process(parsed);
  const rule = solidRules.find((r) => r.id === 'switch-size');
  if (!rule) throw new Error('no switch-size rule');
  return rule.analyze({ projectRoot: '/app', facts: { switches } as never, formats: ['go'], thresholds: {} });
}

describe('switch-size', () => {
  it('states the case count and the limit', async () => {
    const [f] = await switchFindings(goSwitch(9));
    expect(f.message).toBe('Switch statement has 10 case clauses (`default` included), more than the limit of 8.');
  });

  it('does not report a switch at the limit', async () => {
    expect(await switchFindings(goSwitch(7))).toEqual([]);
  });

  it('suggests a lookup table or merged cases for an expression switch', async () => {
    const [f] = await switchFindings(goSwitch(9));
    expect(f.suggestion).toMatch(/^If each case maps a value to a result/);
    expect(f.suggestion).toContain('replace the cases with a lookup table (a map from case value to result');
    expect(f.suggestion).toContain('merge cases that do the same thing');
  });

  it('suggests an interface method for a type switch', async () => {
    const [f] = await switchFindings(goSwitch(9, true));
    expect(f.message).toMatch(/^Type switch has 10 case clauses/);
    expect(f.suggestion).toContain('interface method each type implements');
  });

  it('gives the dismiss path for a switch that is right as it stands', async () => {
    for (const typeSwitch of [false, true]) {
      const [f] = await switchFindings(goSwitch(9, typeSwitch));
      expect(f.suggestion).toContain('code-audit dismiss <fingerprint> --reason');
    }
  });
});
