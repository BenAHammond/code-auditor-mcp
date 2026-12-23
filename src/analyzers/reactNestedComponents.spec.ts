/**
 * An element inside a render helper nested in a component belongs to the
 * helper only: each react finding about it is reported once, for the innermost
 * component that renders it. Top-level helpers keep their own findings.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';
import { scanParsedFile } from '../languages/typescript/reactComponentScan.js';
import { analyzeComponent, DEFAULT_REACT_CONFIG } from './reactAnalyzer.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** Every react finding in `source`, as [symbol, rule, line]. */
async function findings(source: string): Promise<Array<[string | undefined, string, number | undefined]>> {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile('src/Outer.tsx');
  const ast = await adapter.parse('src/Outer.tsx', source);
  const scan = scanParsedFile(ast, source, 'src/Outer.tsx', { includeTests: true, includeStories: true, extractHooks: true, extractProps: true, detectComplexity: true, extractImports: true });
  return scan.components.flatMap((c) => analyzeComponent(c, DEFAULT_REACT_CONFIG, scan).map((v) => [v.componentName, v.rule, v.line] as [string | undefined, string, number | undefined]));
}

describe('react — elements of a nested render helper', () => {
  it('reports each finding for an element of a nested helper once, for the helper', async () => {
    const source = [
      'export function Outer({ f }: { f: () => void }) {',
      '  const renderRow = () => <div onClick={f}>x</div>;',
      '  return <section>{renderRow()}</section>;',
      '}',
    ].join('\n');
    const atLine2 = (await findings(source)).filter(([, , line]) => line === 2);
    expect(atLine2.length).toBeGreaterThan(0);
    expect(atLine2.every(([symbol]) => symbol === 'renderRow')).toBe(true);
    const keys = atLine2.map(([s, r, l]) => `${s}|${r}|${l}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('still reports a top-level render helper list without keys', async () => {
    const source = [
      'export function renderCell(items: string[]) {',
      '  return items.map((i) => <li>{i}</li>);',
      '}',
    ].join('\n');
    const keys = (await findings(source)).filter(([, rule, line]) => rule === 'performance' && line === 2);
    expect(keys.map(([symbol]) => symbol)).toEqual(['renderCell']);
  });
});
