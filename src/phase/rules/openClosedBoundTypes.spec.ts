/**
 * open-closed counts an `instanceof` only against a type the file binds (an
 * import or a declaration); an ambient global (`HTMLInputElement`, `TypeError`)
 * is a platform check.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../../languages/index.js';
import { runPhaseModelOverFiles } from '../phaseModel.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** The open-closed findings for one TypeScript file. */
async function openClosed(content: string) {
  const { findings } = await runPhaseModelOverFiles([{ path: '/p/src/tracker.ts', content }], new Map(), {
    projectRoot: '/p', enabledRules: new Set(['solid/open-closed']),
  });
  return findings.filter((f) => f.ruleId === 'solid/open-closed');
}

describe('ambient global not counted', () => {
  it('instanceof HTMLInputElement and TypeError raise nothing', async () => {
    expect(await openClosed([
      'export class Tracker {',
      '  track(el: Element, e: unknown) {',
      '    if (el instanceof HTMLInputElement && el.type === "password") return;',
      '    if (e instanceof TypeError) return;',
      '  }',
      '}',
    ].join('\n'))).toEqual([]);
  });
});

describe('imported or declared type still counted', () => {
  it.each([
    ["import { Circle } from './circle';", 'a named import'],
    ["import Circle from './circle';", 'a default import'],
    ['class Circle {}', 'a declaration in the file'],
    ["const { Circle } = require('./circle');", 'a destructured require'],
    ["const {\n  Square,\n  Circle,\n} = require('./shapes');", 'a destructured require over several lines'],
  ])('%s (%s) counts', async (binding) => {
    const found = await openClosed([
      binding,
      'export class Painter {',
      '  draw(shape: unknown) {',
      '    if (shape instanceof Circle) return 1;',
      '    return 0;',
      '  }',
      '}',
    ].join('\n'));
    expect(found.map((f) => f.symbol)).toEqual(['Painter']);
  });
});
