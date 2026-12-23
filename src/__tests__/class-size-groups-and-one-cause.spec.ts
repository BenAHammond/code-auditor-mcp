/**
 * solid/class-size: the method-count fix names the method groups to split out
 * (methods sharing a subject word), and a class of trivial methods is reported
 * once, for its count; the aggregate-complexity finding stays for a class with
 * complex methods, and names them. The `it` names are the card's criteria.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { DEFAULT_SOLID_CONFIG } from '../config/solidConfig.js';
import { solidViolations, type SolidViolation } from './helpers/solidFindings.js';
import type { ThresholdValues } from '../phase/types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** The class-size findings for one TypeScript class. */
async function classSize(code: string): Promise<SolidViolation[]> {
  const vs = await solidViolations(code, 'client.ts', DEFAULT_SOLID_CONFIG as ThresholdValues);
  return vs.filter((v) => v.rule === 'solid/class-size');
}

/** A one-line method named `name`. */
const trivial = (name: string): string => `  ${name}() { return this.tb.pipe('${name}'); }`;

/** A method of cyclomatic complexity `n` (n - 1 `if`s). */
function complexMethod(name: string, n: number): string {
  const ifs = Array.from({ length: n - 1 }, (_, i) => `    if (x === ${i}) return ${i};`).join('\n');
  return `  ${name}(x: number) {\n${ifs}\n    return -1;\n  }`;
}

describe('class-size: name the groups, one finding per cause', () => {
  it('fix names prefix groups', async () => {
    const names = [
      ...Array.from({ length: 12 }, (_, i) => `httpPipe${i}`),
      ...Array.from({ length: 9 }, (_, i) => `tcpPipe${i}`),
      ...Array.from({ length: 5 }, (_, i) => `dnsPipe${i}`),
    ];
    const found = await classSize(`export class Client {\n${names.map(trivial).join('\n')}\n}\n`);
    expect(found).toHaveLength(1);
    const fix = found[0].resolution?.summary ?? '';
    expect(fix).toContain('http* (12 methods)');
    expect(fix).toContain('tcp* (9 methods)');
    expect(fix).toContain('dns* (5 methods)');
    expect(fix).toContain('code-audit dismiss <fingerprint> --reason');
  });

  it('a leading verb shared by most methods groups by the subject after it', async () => {
    const names = [
      ...Array.from({ length: 12 }, (_, i) => `getHttpPipe${String.fromCharCode(97 + i)}`),
      ...Array.from({ length: 10 }, (_, i) => `getTcpPipe${String.fromCharCode(97 + i)}`),
    ];
    const [f] = await classSize(`export class Client {\n${names.map(trivial).join('\n')}\n}\n`);
    expect(f.resolution?.summary).toContain('*http* (12 methods)');
    expect(f.resolution?.summary).toContain('*tcp* (10 methods)');
  });

  it('a leading connective groups with the word after it', async () => {
    const names = [
      ...['where', 'whereIn', 'whereNull', 'orWhere', 'orWhereIn', 'orWhereNull', 'andWhere'],
      ...['having', 'havingIn', 'orHaving', 'orHavingIn'],
      ...Array.from({ length: 10 }, (_, i) => `select${String.fromCharCode(65 + i)}x`),
    ];
    const [f] = await classSize(`export class Builder {\n${names.map(trivial).join('\n')}\n}\n`);
    const fix = f.resolution?.summary ?? '';
    expect(fix).toContain('where* (7 methods)');
    expect(fix).toContain('having* (4 methods)');
    expect(fix).not.toContain('or*');
  });

  it('a connective after the leading word is not a subject either', async () => {
    const names = [
      'on', 'onIn', 'onNotIn', 'orOnIn', 'andOnNotIn', 'onNull', 'onNotNull', 'orOnNull',
      'onExists', 'onNotExists', 'orOnExists', 'onBetween', 'onNotBetween', 'orOnBetween',
      'using', 'type', 'clear', 'toSql', 'clone', 'value', 'whereRaw', 'grouping',
    ];
    const [f] = await classSize(`export class Join {\n${names.map(trivial).join('\n')}\n}\n`);
    const fix = f.resolution?.summary ?? '';
    expect(fix).toContain('*in* (4 methods)');
    expect(fix).toContain('*null* (3 methods)');
    expect(fix).not.toContain('*not*');
  });

  it('trivial methods are reported once', async () => {
    const names = Array.from({ length: 184 }, (_, i) => `endpoint${i}`);
    const found = await classSize(`export class Catalog {\n${names.map(trivial).join('\n')}\n}\n`);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('has 184 methods');
  });

  it('a complex class keeps its complexity finding', async () => {
    const body = [
      complexMethod('parseA', 45), complexMethod('parseB', 45), complexMethod('parseC', 45),
      ...Array.from({ length: 7 }, (_, i) => complexMethod(`step${i}`, 3)),
    ].join('\n');
    const found = await classSize(`export class Parser {\n${body}\n}\n`);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('aggregate cyclomatic complexity');
    const fix = found[0].resolution?.summary ?? '';
    for (const m of ['parseA (45)', 'parseB (45)', 'parseC (45)']) expect(fix).toContain(m);
    expect(fix).not.toContain('step0');
  });
});
