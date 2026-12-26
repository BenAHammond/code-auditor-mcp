/**
 * The style invariants (style-mechanism, no-raw-values) query the style index
 * at stage 3. The index is written from the phase model's style-declarations
 * fact at the end of stage 2, so the invariants see the declarations of the
 * run itself: a stylesheet, a markup `<style>` block and a TSX inline style.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const RULES = {
  rules: [
    { id: 'tailwind-only', kind: 'style-mechanism', severity: 'severe', allow: ['tailwind'], message: 'style with Tailwind only' },
    { id: 'no-raw-color', kind: 'no-raw-values', severity: 'severe', properties: ['color'], message: 'colors come from tokens' },
  ],
};

/** One raw color per mechanism: a stylesheet, a Vue `<style>` block, a TSX inline style. */
const FILES: Record<string, string> = {
  'src/theme.css': '.card {\n  color: #ff0000;\n}\n',
  'src/Badge.vue': '<template><span class="badge">new</span></template>\n<style>\n.badge {\n  color: #00ff00;\n}\n</style>\n',
  'src/Tag.tsx': '/** A tag. */\nexport function Tag() {\n  return <span style={{ color: "#0000ff" }}>tag</span>;\n}\n',
};

/** The two invariants' findings as `rule file`, sorted and de-duplicated. */
async function styleInvariantFindings(): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-style-inv-'));
  try {
    await writeFile(join(dir, '.codeauditor.json'), JSON.stringify(RULES));
    for (const [rel, text] of Object.entries(FILES)) {
      await mkdir(join(dir, rel, '..'), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    const ids = new Set(RULES.rules.map((r) => r.id));
    return [...new Set(Object.values(result.analyzerResults ?? {})
      .flatMap((a) => a.violations ?? [])
      .filter((v) => ids.has(v.rule))
      .map((v) => `${v.rule} ${v.file.replace(`${dir}/`, '')}`))]
      .sort();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('style invariants read the style index this run wrote', () => {
  it('see the stylesheet, markup and inline declarations', async () => {
    expect(await styleInvariantFindings()).toEqual([
      'no-raw-color src/Badge.vue',
      'no-raw-color src/Tag.tsx',
      'no-raw-color src/theme.css',
      'tailwind-only src/Badge.vue',
      'tailwind-only src/Tag.tsx',
      'tailwind-only src/theme.css',
    ]);
  });
});
