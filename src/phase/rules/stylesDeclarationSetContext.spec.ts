/**
 * declaration-set-similarity compares rules only within one at-rule context: a
 * dark palette inside `@media (prefers-color-scheme: dark)` and its forced-dark
 * twin at top level cannot be one rule in plain CSS.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../../languages/index.js';
import { runStylesSlice } from '../runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const PALETTE = ['background: #111', 'color: #eee', 'border-color: #333', 'outline-color: #4af', 'caret-color: #888', 'accent-color: #4af'].map((d) => `  ${d};`).join('\n');

/** The declaration-set-similarity findings for one stylesheet. */
async function similar(css: string) {
  const found = await runStylesSlice([{ path: '/p/site/memo.css', content: css }], '/p', { declarationSetMinDeclarations: 5 });
  return found.filter((f) => f.ruleId === 'styles/declaration-set-similarity');
}

describe('rules in different at-rule contexts not paired', () => {
  it('a palette inside @media and its twin at top level raise nothing', async () => {
    expect(await similar(`@media (prefers-color-scheme: dark) {\n  :root:not([data-theme="light"]) {\n${PALETTE}\n  }\n}\n:root[data-theme="dark"] {\n${PALETTE}\n}\n`)).toEqual([]);
  });
});

describe('rules in the same context still paired', () => {
  it('two top-level rules sharing every declaration are reported', async () => {
    const block = ['color: #333', 'padding: 4px', 'margin: 8px', 'border: 0', 'font-weight: 600'].map((d) => `  ${d};`).join('\n');
    expect(await similar(`.a {\n${block}\n}\n.b {\n${block}\n}\n`)).toHaveLength(1);
  });
});
