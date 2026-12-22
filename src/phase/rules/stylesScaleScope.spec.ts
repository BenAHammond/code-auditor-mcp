/**
 * styles/off-scale judges a stylesheet against the scale its own package
 * declares (or the packages whose tokens it uses), not a scale declared in an
 * unrelated package. Unit tests run on the in-memory file system
 * (test/hermetic/setup.ts), so the package.json files below exist only there.
 * The `describe` blocks are the card's criteria.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { initializeLanguages, initParsers } from '../../languages/index.js';
import { runStylesSlice } from '../runner.js';

const ROOT = '/scope-repo';
const TOKENS = '@theme {\n  --text-body: 1rem;\n  --text-small: 0.75rem;\n}\n';
const SIZES = '.a { font-size: 0.9rem; }\n.b { font-size: 1rem; }\n';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  mkdirSync(`${ROOT}/app/src`, { recursive: true });
  writeFileSync(`${ROOT}/app/package.json`, '{"name":"app"}');
});

/** The off-scale findings' files for the given stylesheets beside the app's tokens. */
async function offScaleFiles(sheets: Record<string, string>): Promise<string[]> {
  const files = [{ path: `${ROOT}/app/src/tokens.css`, content: TOKENS }, ...Object.entries(sheets).map(([path, content]) => ({ path, content }))];
  const found = await runStylesSlice(files, ROOT, { offScaleMinDeclarations: 1 });
  return found.filter((f) => f.ruleId === 'styles/off-scale').map((f) => f.file);
}

describe('outside the declaring package not reported', () => {
  it('a stylesheet in no package of the scale raises no off-scale finding', async () => {
    expect(await offScaleFiles({ [`${ROOT}/site/memo.css`]: SIZES })).toEqual([]);
  });
});

describe('inside the declaring package still reported', () => {
  it('a stylesheet in the package that declares the scale is judged by it', async () => {
    expect(await offScaleFiles({ [`${ROOT}/app/src/page.css`]: SIZES, [`${ROOT}/site/memo.css`]: SIZES })).toEqual([`${ROOT}/app/src/page.css`]);
  });

  it('a stylesheet in another package that uses the scale\'s tokens is judged by it', async () => {
    const sheet = '.a { font-size: 0.9rem; }\n.b { font-size: var(--text-body); }\n';
    expect(await offScaleFiles({ [`${ROOT}/web/ui.css`]: sheet })).toEqual([`${ROOT}/web/ui.css`]);
  });
});
