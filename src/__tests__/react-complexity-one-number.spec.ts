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
