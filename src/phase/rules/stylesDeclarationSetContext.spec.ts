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

/** Five declarations two rules can share. */
const BLOCK = ['color: #333', 'padding: 4px', 'margin: 8px', 'border: 0', 'font-weight: 600'].map((d) => `  ${d};`).join('\n');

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
    const block = BLOCK;
    expect(await similar(`.a {\n${block}\n}\n.b {\n${block}\n}\n`)).toHaveLength(1);
  });
});

describe('the message names both rules and what to do', () => {
  it('counts declarations as written, not their longhands, when rules differ', async () => {
    const base = [...BLOCK.split('\n').map((d) => d.trim().replace(/;$/, '')), 'gap: 2px', 'inset: 0', 'outline: 0', 'opacity: 1', 'z-index: 1'];
    const css = `.a {\n${base.map((d) => `  ${d};`).join('\n')}\n}\n.b {\n${[...base, 'cursor: pointer'].map((d) => `  ${d};`).join('\n')}\n}\n`;
    const [f] = await similar(css);
    expect(f.message).toContain('share 10 declarations (".a" has 10, ".b" has 11)');
  });

  const block = BLOCK;

  it('two rules in one file: both lines, and a combined selector as the fix', async () => {
    const [f] = await similar(`.a {\n${block}\n}\n.b {\n${block}\n}\n`);
    expect(f.message).toBe('Declaration-set similarity: ".a" (line 2) and ".b" (line 9) in this file have the same 5 declarations.');
    expect(f.resolution?.summary).toContain('a combined selector `.a, .b { … }`');
    expect(f.resolution?.summary).toContain('code-audit dismiss <fingerprint>');
  });

  it('the same rule in two files: the other file and line, and that it is a copy', async () => {
    const found = await runStylesSlice([
      { path: '/p/app/Home.module.css', content: `.card {\n${block}\n}\n` },
      { path: '/p/templates/Home.module.css', content: `\n\n.card {\n${block}\n}\n` },
    ], '/p', { declarationSetMinDeclarations: 5 });
    const [f] = found.filter((x) => x.ruleId === 'styles/declaration-set-similarity');
    expect(f.message).toMatch(/^Declaration-set similarity: "\.card" here and "\.card" at \S*Home\.module\.css:\d+ have the same 5 declarations: the rule is copied between files\.$/);
    expect(f.resolution?.summary).toContain('Keep the rule in one stylesheet and use it from the other');
    expect(f.resolution?.summary).toContain('templates a generator copies out');
  });
});
