/**
 * A class declared at line 1 column 1 shares its start position with the file
 * root (`program`). The plain location index is root-wins on that collision, so
 * the class used to resolve to the whole-file node and inherit every
 * `instanceof` in the file — an empty `class Circle {}` on line 1 drew a
 * solid/open-closed finding for a later class's type switch.
 *
 * Class nodes are now resolved kind-aware (`findNodeOfKindByLocation` +
 * `adapter.isClass`): the class symbol's facts come from its own
 * `class_declaration`, wherever it sits in the file.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { parseFile } from '../languages/adapterBridge.js';
import type { LanguageAdapter } from '../languages/types.js';
import { runFileSymbolsSlice } from '../phase/runner.js';
import { findNodeByLocation, findNodeOfKindByLocation } from '../languages/locationIndex.js';
import { UniversalSOLIDAnalyzer, DEFAULT_SOLID_CONFIG } from '../analyzers/universal/UniversalSOLIDAnalyzer.js';

let tsAdapter: LanguageAdapter;

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  tsAdapter = LanguageRegistry.getInstance().getAdapterForFile('test.ts')!;
}, 30_000);

/** The open-closed findings' symbols over a single-file fixture. */
async function ocpSymbols(source: string): Promise<string[]> {
  const findings = await runFileSymbolsSlice([{ path: 'fixture.ts', content: source }]);
  return findings
    .filter((f) => f.ruleId === 'solid/open-closed')
    .map((f) => String((f as { symbol?: string }).symbol ?? ''))
    .sort();
}

const CARD_REPRO = `class Circle {}
class Square {}
class Area {
  compute(shape: unknown) {
    if (shape instanceof Circle) return 1;
    return 0;
  }
}
`;

describe('solid/open-closed — a first-line class gets only its own body', () => {
  it('does not flag an empty class at 1:1; the later type switch still fires (card repro)', async () => {
    expect(await ocpSymbols(CARD_REPRO)).toEqual(['Area']);
  });

  it('still flags a real type switch inside the line-1 class itself', async () => {
    const src = `class Area {
  compute(shape: unknown) {
    if (shape instanceof Circle) return 1;
    return 0;
  }
}
class Circle {}
`;
    expect(await ocpSymbols(src)).toEqual(['Area']);
  });

  it('is unchanged for classes not on line 1 (leading import)', async () => {
    const src = `import { x } from './x.js';\n${CARD_REPRO}`;
    expect(await ocpSymbols(src)).toEqual(['Area']);
  });

  it('handles `export class` on line 1', async () => {
    const src = CARD_REPRO.replace('class Circle {}', 'export class Circle {}');
    expect(await ocpSymbols(src)).toEqual(['Area']);
  });

  it('handles a decorated class on line 1 (decorator starts the class_declaration)', async () => {
    const src = `@sealed\nclass Circle {}\n${CARD_REPRO.split('\n').slice(1).join('\n')}`;
    expect(await ocpSymbols(src)).toEqual(['Area']);
  });

  it('handles an abstract class on line 1', async () => {
    const src = CARD_REPRO.replace('class Circle {}', 'abstract class Circle {}');
    expect(await ocpSymbols(src)).toEqual(['Area']);
  });
});

describe('findNodeOfKindByLocation', () => {
  it('returns the class_declaration, not program, for a class at 1:1', () => {
    const ast = parseFile('fixture.ts', CARD_REPRO)!;
    const cls = tsAdapter.extractClasses(ast).find((c) => c.name === 'Circle')!;
    expect(findNodeByLocation(ast.root, cls.location.start)?.type).toBe('program');
    const node = findNodeOfKindByLocation(ast.root, cls.location.start, (n) => tsAdapter.isClass(n));
    expect(node?.type).toBe('class_declaration');
    expect(node?.location.end.line).toBe(1);
  });

  it('returns null when no node of the kind starts there', () => {
    const ast = parseFile('fixture.ts', CARD_REPRO)!;
    expect(findNodeOfKindByLocation(ast.root, { line: 99, column: 1 }, (n) => tsAdapter.isClass(n))).toBeNull();
  });
});

describe('legacy UniversalSOLIDAnalyzer open-closed shares the fix', () => {
  it('does not flag the line-1 empty class; still flags Area', async () => {
    const ast = parseFile('fixture.ts', CARD_REPRO)!;
    const vs = (await (new UniversalSOLIDAnalyzer() as any).analyzeAST(
      ast, tsAdapter, DEFAULT_SOLID_CONFIG, CARD_REPRO,
    )) as Array<{ rule?: string; message?: string }>;
    const msgs = vs.filter((v) => v.rule === 'solid/open-closed').map((v) => v.message ?? '');
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain('"Area"');
  });
});
