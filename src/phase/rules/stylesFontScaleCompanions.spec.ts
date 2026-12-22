/**
 * The declared font-size scale is the project's `--text-*` sizes, not their
 * Tailwind v4 companions (`--text-body--line-height: 1.5` is a line height).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../../languages/index.js';
import { runStylesSlice } from '../runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const TOKENS = `@theme {
  --text-body: 1rem;
  --text-body--line-height: 1.5;
  --text-small: 0.75rem;
  --text-small--letter-spacing: 0.01em;
}
`;
const PAGE = `.a { font-size: 11px; }\n.b { font-size: 16px; }\n.c { font-size: 12px; }\n`;

describe('companion not a scale step', () => {
  it('names only declared sizes as the nearest scale values', async () => {
    const findings = await runStylesSlice(
      [{ path: '/p/src/tokens.css', content: TOKENS }, { path: '/p/src/page.css', content: PAGE }],
      '/p',
      { offScaleMinDeclarations: 1 },
    );
    const off = findings.filter((f) => f.ruleId === 'styles/off-scale');
    expect(off.map((f) => f.message)).toEqual([
      'Off-scale "font-size" value: "11px" (11px) is not on the project\'s declared font-size scale. It is below the smallest scale value, 12px.',
    ]);
  });
});
