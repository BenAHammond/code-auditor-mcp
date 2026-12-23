/**
 * React `complexity` measures a component with the same cyclomatic count as
 * solid/method-complexity, names that number and the component limit, and
 * leaves a component over method-complexity's limit to that rule, so each
 * function is reported once. Thresholds come from the real resolver, so the
 * borrowed limit is the one the solid config carries.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runReactComponentsSlice, runFileSymbolsSlice } from '../phase/runner.js';
import { resolvePhaseThresholds } from '../phase/config.js';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';
import { scanParsedFile } from '../languages/typescript/reactComponentScan.js';
import { analyzeComponent, DEFAULT_REACT_CONFIG } from '../analyzers/reactAnalyzer.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** A component whose cyclomatic complexity is `n`: 1 plus `n - 1` ifs. */
function componentOf(n: number): string {
  const ifs = Array.from({ length: n - 1 }, (_, i) => `  if (props.x === ${i}) return <span>{${i}}</span>;`);
  return ['export function Panel(props: { x: number }) {', ...ifs, '  return <div />;', '}', ''].join('\n');
}

async function findingsFor(n: number) {
  const files = [{ path: '/p/src/Panel.tsx', content: componentOf(n) }];
  const thresholds = resolvePhaseThresholds({});
  const react = (await runReactComponentsSlice(files, thresholds.get('complexity'))).filter((f) => f.ruleId === 'complexity');
  const method = (await runFileSymbolsSlice(files, thresholds.get('solid/method-complexity'))).filter((f) => f.ruleId === 'solid/method-complexity');
  return { react, method };
}

describe('one function, one finding', () => {
  it('a component with cyclomatic complexity 60 is reported by method-complexity only', async () => {
    const { react, method } = await findingsFor(60);
    expect(method).toHaveLength(1);
    expect(method[0].message).toContain('cyclomatic complexity 60');
    expect(react).toEqual([]);
  });
});

describe('component over the component limit names the shared number and the limit', () => {
  it('a component with cyclomatic complexity 25 gets one complexity finding with that number', async () => {
    const { react, method } = await findingsFor(25);
    expect(method).toEqual([]);
    expect(react).toHaveLength(1);
    expect(react[0].message).toBe('Component "Panel" has cyclomatic complexity 25, exceeding the component maximum of 20.');
    expect(react[0].suggestion).toMatch(/Split the returned JSX into child components/);
    expect(react[0].suggestion).toMatch(/hooks or helpers/);
  });

  it('a component at the limit is not reported', async () => {
    expect((await findingsFor(20)).react).toEqual([]);
  });
});

describe('a lowercase helper that returns JSX is not a component', () => {
  /** A helper named `name` with cyclomatic complexity 26, returning JSX. */
  const helper = (name: string, arrow: boolean) => {
    const ifs = Array.from({ length: 25 }, (_, i) => `  if (v === '${i}') return <b>{v}</b>;`);
    const head = arrow ? `export const ${name} = (v: string) => {` : `export function ${name}(v: string) {`;
    return [head, ...ifs, '  return <i />;', arrow ? '};' : '}', ''].join('\n');
  };
  const complexityNames = async (content: string) =>
    (await runReactComponentsSlice([{ path: '/p/src/cells.tsx', content }], resolvePhaseThresholds({}).get('complexity')))
      .filter((f) => f.ruleId === 'complexity').map((f) => f.symbol);

  it('function renderCell and const renderCell are not judged as components', async () => {
    expect(await complexityNames(helper('renderCell', false))).toEqual([]);
    expect(await complexityNames(helper('renderCell', true))).toEqual([]);
  });

  it('the same body named RenderCell still is one', async () => {
    expect(await complexityNames(helper('RenderCell', false))).toEqual(['RenderCell']);
    expect(await complexityNames(helper('RenderCell', true))).toEqual(['RenderCell']);
  });

  it('a helper gets no prop-types or memo advice; the component does', async () => {
    const cfg = { ...DEFAULT_REACT_CONFIG, requirePropTypes: true, requireMemoization: true };
    /** Rules of the whole-component findings for an untyped-parameter function named `name`. */
    const wholeComponentRules = async (name: string) => {
      const ifs = Array.from({ length: 8 }, (_, i) => `  if (v === '${i}') return <b>{v}</b>;`);
      const content = [`export function ${name}(v) {`, ...ifs, '  return <i />;', '}', ''].join('\n');
      const adapter = LanguageRegistry.getInstance().getAdapterForFile('src/cells.tsx');
      const scan = scanParsedFile(await adapter.parse('src/cells.tsx', content), content, 'src/cells.tsx', { includeTests: true, includeStories: true, extractHooks: true, extractProps: true, detectComplexity: true, extractImports: true });
      return scan.components.flatMap((c) => analyzeComponent(c, cfg, scan))
        .filter((v) => v.rule === 'missing-props' || /memoiz/i.test(v.message)).map((v) => v.rule).sort();
    };
    expect(await wholeComponentRules('renderCell')).toEqual([]);
    expect(await wholeComponentRules('RenderCell')).toEqual(['missing-props', 'performance']);
  });
});

describe('a class component is measured by its render method', () => {
  it('branches in render count; branches in other methods do not', async () => {
    const ifs = (n: number) => Array.from({ length: n }, (_, i) => `    if (this.props.x === ${i}) return <b>{${i}}</b>;`).join('\n');
    const content = `import React from 'react';
export class Board extends React.Component<{ x: number }> {
  handle() {
${ifs(30)}
    return null;
  }
  render() {
${ifs(24)}
    return <div />;
  }
}
`;
    const found = (await runReactComponentsSlice([{ path: '/p/src/Board.tsx', content }], resolvePhaseThresholds({}).get('complexity')))
      .filter((f) => f.ruleId === 'complexity');
    expect(found.map((f) => f.message)).toEqual(['Component "Board" has cyclomatic complexity 25, exceeding the component maximum of 20.']);
  });
});
