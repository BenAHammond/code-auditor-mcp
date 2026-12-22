/** The component scanner reads which components are wrapped in memo. */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../index.js';
import { buildReactComponents } from '../../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** [name, componentType] for each component the scanner finds in one file. */
async function kinds(content: string): Promise<[string, string][]> {
  const facts = await buildReactComponents([{ path: '/app/Row.tsx', content }]);
  return facts.flatMap((f) => (f.components ?? []).map((c) => [c.name, c.componentType] as [string, string]));
}

const BODY = '({ onSelect }) {\n  return <div onClick={onSelect}>row</div>;\n}';

describe('memo-wrapped components', () => {
  it('reads `memo(function Row …)` as the memo component Row', async () => {
    expect(await kinds(`import { memo } from 'react';\nexport const Row = memo(function Row${BODY});\n`)).toEqual([['Row', 'memo']]);
  });

  it('reads `React.memo(() => …)` as memo', async () => {
    expect(await kinds("import React from 'react';\nexport const Row = React.memo(({ onSelect }) => <div onClick={onSelect}>row</div>);\n")).toEqual([['Row', 'memo']]);
  });

  it('reads a plain function exported as `memo(Row)` as memo', async () => {
    expect(await kinds(`import { memo } from 'react';\nfunction Row${BODY}\nexport default memo(Row);\n`)).toEqual([['Row', 'memo']]);
  });

  it('keeps a plain function component functional', async () => {
    expect(await kinds(`export function Row${BODY}\n`)).toEqual([['Row', 'functional']]);
  });
});
