/**
 * The documentation rules judge every form a TypeScript API is written in, and find a doc where
 * the language's tools put it:
 * - an exported arrow or function expression (`export const f = () => …`) is an exported function;
 * - a doc above a member's decorators documents the member;
 * - an overloaded function's doc sits on its first signature;
 * - an ECMAScript `#private` method is not public API;
 * - a doc in any script says something, and so does TSDoc's block `@inheritDoc`;
 * - a Go doc opening with its function's name (`// TODO returns …` on `func TODO`) is no placeholder;
 * - a comment that says nothing is to be replaced, not added to;
 * - a placeholder's wrapped continuation says nothing, a sentence after it (even one
 *   opening with `` `id` ``) still does;
 * - a documentation rule turned off in config reports that, not "clean";
 * - an accessor pair is one member: documented by either accessor, reported once;
 * - a function returning a value it does not annotate still needs `@returns`.
 * - an exported interface, type alias or enum needs a doc, as a Go type does.
 *
 * Integration suite: a real audit of a temporary project.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { auditFiles } from '../../../test/hermetic/audit.js';
import type { Violation } from '../../types.js';

const FILES = {
  'package.json': '{"name":"docs","type":"module"}\n',
  'src/arrows.ts': [
    '/** Adds one. @param x - The number. @returns x plus one. */',
    'export const documented = (x: number): number => x + 1;',
    'export const bareArrow = (x: number): number => x + 1;',
    'export const bareExpr = function (x: number): number { return x; };',
    '',
  ].join('\n'),
  'src/service.ts': [
    'const Log = (): MethodDecorator => () => undefined;',
    '/** Users by id. */',
    'export class UserService {',
    '  /**',
    '   * Fetches a user by id.',
    '   * @param id - The user id.',
    '   * @returns The user name.',
    '   */',
    '  @Log()',
    '  get(id: string): string {',
    '    return id;',
    '  }',
    '',
    '  /**',
    '   * Finds by id or name.',
    '   * @param key - The id or name.',
    '   * @returns The match.',
    '   */',
    '  find(key: number): string;',
    '  find(key: string): string;',
    '  find(key: number | string): string {',
    '    return String(key);',
    '  }',
    '',
    '  #hidden(): void {}',
    '}',
    '',
    '/**',
    ' * Parses a value.',
    ' * @param v - The value.',
    ' * @returns The parsed number.',
    ' */',
    'export function parse(v: string): number;',
    'export function parse(v: number): number;',
    'export function parse(v: string | number): number {',
    '  return Number(v);',
    '}',
    '',
  ].join('\n'),
  'src/store.ts': [
    '/** Базовый класс хранилища. */',
    'export abstract class Base {',
    '  /** Сохраняет запись. */',
    '  abstract save(): void;',
    '}',
    '/** In memory. */',
    'export class Mem extends Base {',
    '  /** @inheritDoc */',
    '  save(): void {}',
    '  /** TODO */',
    '  load(): void {}',
    '  /**',
    '   * TODO: rewrite',
    '   * `key` must be non-empty.',
    '   */',
    '  check(key: string): void {}',
    '  /**',
    '   * TODO: describe how the',
    '   * cache is warmed',
    '   */',
    '  warm(): void {}',
    '}',
    '',
  ].join('\n'),
  'src/returns.ts': [
    '/** Wraps a path in a record. */',
    'export function wrap(path: string) {',
    '  const trimmed = path.trim();',
    '  const lower = trimmed.toLowerCase();',
    '  return { path: lower };',
    '}',
    '/** Logs each path. */',
    'export function logAll(paths: string[]) {',
    '  const seen = paths.map((p) => {',
    '    return p.trim();',
    '  });',
    '  console.log(seen);',
    '  return;',
    '}',
    '/** Doubles a number. */',
    'export const twice = (n: number) =>',
    '  n',
    '  *',
    '  2',
    '  +',
    '  0;',
    '',
  ].join('\n'),
  'src/shapes.ts': [
    '/** A shape anything can draw. */',
    'export interface Drawn { draw(): void }',
    'export interface Bare { x: number }',
    'export type Point = { x: number; y: number };',
    'export enum Mode { On, Off }',
    'interface Hidden { y: number }',
    'export const origin: Point & Hidden = { x: 0, y: 0 };',
    '',
  ].join('\n'),
  'src/gauge.ts': [
    '/** A gauge. */',
    'export class Gauge {',
    '  #v = 0;',
    '  /** The current reading. */',
    '  get value(): number { return this.#v; }',
    '  set value(v: number) { this.#v = v; }',
    '}',
    '/** A meter. */',
    'export class Meter {',
    '  #v = 0;',
    '  get level(): number { return this.#v; }',
    '  set level(v: number) { this.#v = v; }',
    '}',
    '',
  ].join('\n'),
  'go.mod': 'module example.com/ctx\n\ngo 1.22\n',
  'ctx/ctx.go': 'package ctx\n\n// Context carries values.\ntype Context interface{}\n\n// TODO returns a non-nil, empty Context.\nfunc TODO() Context { return nil }\n\n// Stub: fill in.\nfunc Stub() {}\n',
};

describe('documentation rules on TypeScript forms', () => {
  let docFindings: Violation[];

  beforeAll(async () => {
    const audited = await auditFiles(FILES);
    docFindings = audited.findings(/^(function|method|class|return)-documentation$/);
  }, 120_000);

  const named = (name: string): Violation[] => docFindings.filter((v) => v.message.includes(`'${name}'`));

  it('reports an undocumented exported arrow and function expression', () => {
    expect(named('bareArrow').map((v) => v.rule)).toEqual(['function-documentation']);
    expect(named('bareExpr').map((v) => v.rule)).toEqual(['function-documentation']);
  });

  it('finds the doc above an exported arrow\'s declaration', () => {
    expect(named('documented')).toEqual([]);
  });

  it('finds a member\'s doc above its decorators', () => {
    expect(named('UserService.get')).toEqual([]);
  });

  it('finds an overloaded function\'s and method\'s doc on the first signature', () => {
    expect(named('parse')).toEqual([]);
    expect(named('UserService.find')).toEqual([]);
  });

  it('asks for @returns on a function that returns a value it does not annotate', () => {
    const returns = (name: string) => named(name).filter((v) => v.rule === 'return-documentation');
    expect(returns('wrap').map((v) => v.line)).toEqual([2]);
    expect(returns('wrap')[0].suggestion ?? returns('wrap')[0].message).toMatch(/the value it returns|missing return/);
    expect(returns('twice').map((v) => v.line)).toEqual([16]);
    // A bare `return;` and a nested callback's return hand the caller nothing.
    expect(returns('logAll')).toEqual([]);
  });

  it('reports undocumented exported interfaces, type aliases and enums', () => {
    expect(['Drawn', 'Bare', 'Point', 'Mode', 'Hidden'].flatMap((n) => named(n).filter((v) => v.rule === 'class-documentation').map((v) => [n, v.line])))
      .toEqual([['Bare', 3], ['Point', 4], ['Mode', 5]]);
  });

  it('takes an accessor pair\'s doc on either accessor for both', () => {
    expect(named('Gauge.value')).toEqual([]);
  });

  it('reports an undocumented accessor pair once', () => {
    expect(named('Meter.level').map((v) => v.line)).toEqual([11]);
  });

  it('does not judge a #private method as public', () => {
    expect(named('UserService.#hidden')).toEqual([]);
  });

  it('reads a doc in Cyrillic as saying something', () => {
    expect(named('Base')).toEqual([]);
  });

  it('takes a block @inheritDoc as the overridden member\'s doc', () => {
    expect(named('Mem.save')).toEqual([]);
  });

  it('reads a Go doc opening with its function\'s name as a doc, though the name is TODO', () => {
    expect(named('TODO')).toEqual([]);
  });

  it('still reads a placeholder that only glues its marker to the name as a placeholder', () => {
    expect(named('Stub').map((v) => v.message)).toEqual([expect.stringContaining('says nothing')]);
  });

  it('says to replace a comment that says nothing, not to add one above it', () => {
    const [load] = named('Mem.load');
    expect(load.message).toContain('says nothing');
    expect(load.suggestion).toContain('Replace the comment above line');
    expect(load.suggestion).not.toContain('Insert above');
  });
});

describe('a placeholder line and what follows it', () => {
  let docFindings: Violation[];
  beforeAll(async () => {
    docFindings = (await auditFiles(FILES)).findings(/^method-documentation$/);
  }, 120_000);
  const named = (name: string): Violation[] => docFindings.filter((v) => v.message.includes(`'${name}'`));

  it('keeps a sentence after a placeholder, though it opens with a code span', () => {
    expect(named('Mem.check')).toEqual([]);
  });

  it('still drops the placeholder\'s wrapped continuation', () => {
    expect(named('Mem.warm').map((v) => v.message)).toEqual([expect.stringContaining('says nothing')]);
  });
});

describe('a documentation rule turned off in config', () => {
  /** The coverage state and reason of each documentation rule, after an audit with these settings. */
  async function coverageWith(documentation: Record<string, unknown>) {
    const { result } = await auditFiles(FILES, { analyzerConfigs: { documentation } });
    return new Map((result.metadata.coverage ?? []).map((c) => [c.ruleId, c]));
  }

  it('reports function and method documentation as turned off, not clean, when requireFunctionDocs is false', async () => {
    const coverage = await coverageWith({ requireFunctionDocs: false });
    for (const rule of ['function-documentation', 'method-documentation']) {
      expect(coverage.get(rule)).toMatchObject({ state: 'notApplicable', reason: expect.stringContaining('requireFunctionDocs is false') });
    }
    // The other documentation rules still run.
    expect(coverage.get('class-documentation')?.state).not.toBe('notApplicable');
  }, 120_000);

  it('reports class documentation as turned off when requireClassDocs is false', async () => {
    const coverage = await coverageWith({ requireClassDocs: false });
    expect(coverage.get('class-documentation')).toMatchObject({ state: 'notApplicable', reason: expect.stringContaining('requireClassDocs is false') });
    expect(coverage.get('function-documentation')?.state).toBe('fired');
  }, 120_000);
});
