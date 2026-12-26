/**
 * Spec 45 R5 + Spec 22 (coverage-gap reframe) — undefined-class reports, does
 * not go silent, when stylesheets were unread; and it distinguishes a typo
 * (near-miss of a defined class) from a coverage gap (no near-miss).
 *
 * Before Spec 45, a single unread stylesheet (an unsupported dialect such as
 * `.sass`/`.less`/`.styl`) made the whole `styles/undefined-class` rule report
 * `notApplicable`, and the pipeline removed its findings. That is the narrowing
 * reverted here: the class usage is still persisted (a row per file/class/line
 * in `style_class_usage`), the set-difference against defined classes still
 * runs, and the result still fires.
 *
 * The coverage-gap reframe splits the result by confidence:
 * - A near-miss of a defined class is a typo → a `styles/undefined-class`
 *   violation, carrying `details.incompleteDefinitions` (the unread-source
 *   list) so "not found" reads as "not found in any *read* stylesheet".
 * - No near-miss is "the tool didn't find a definition, not that none exists" →
 *   a `undefined-class-not-found` coverage diagnostic (off-ladder, never gates).
 *
 * This fixture proves both surfaces at once: a near-miss typo is flagged as a
 * violation AND names the unread `.sass` file, while a far-away class becomes a
 * coverage diagnostic.
 *
 * Integration suite — loads tree-sitter WASM; run with `npm run test:integration`.
 */

import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mkdtemp, writeFile, mkdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';

import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

// Two usages: `real-crad` is a near-miss of the defined `real-card` (a typo),
// `never-defined-anywhere` is far from any defined class (a coverage gap).
/** A component rendering one `<div>` per class, each on its own line. */
function cardTsx(classNames: readonly string[]): string {
  return [
    'export function Card() {',
    '  return (',
    '    <>',
    ...classNames.map((c) => `      <div className="${c}">x</div>`),
    '    </>',
    '  );',
    '}',
  ].join('\n');
}

const TSX_SRC = cardTsx(['real-crad', 'never-defined-anywhere']);

// A real stylesheet with one declaration. The styles analyzer early-returns
// when the index has zero declarations, so a class-only fixture never reaches
// the undefined-class detector.
const CSS_SRC = '.real-card { color: red; }\n';

// A Sass indented-syntax file — a dialect the indexer cannot read, so the
// traverse phase's dialect walk records it as "unsupported style dialect: sass"
// (a walk-level `unread-style-sources` reason, not the index-table half).
const SASS_SRC = '.also-real-card\n  color: blue\n';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('undefined-class coverage-gap reframe (Spec 45 R5 + Spec 22)', () => {
  let testDir: string;

  afterEach(async () => {
    if (testDir) await rm(testDir, { recursive: true, force: true });
  });

  it('flags the near-miss typo as a violation and the far class as a diagnostic', async () => {
    testDir = await mkdtemp(path.join(tmpdir(), 'ca-undef-context-'));
    await mkdir(path.join(testDir, 'src'), { recursive: true });
    await writeFile(path.join(testDir, 'src', 'Card.tsx'), TSX_SRC, 'utf-8');
    await writeFile(path.join(testDir, 'src', 'styles.css'), CSS_SRC, 'utf-8');
    await writeFile(path.join(testDir, 'src', 'theme.sass'), SASS_SRC, 'utf-8');

    const result = await runAudit({
      projectRoot: testDir,
    });

    const stylesViolations = result.analyzerResults['styles']?.violations ?? [];
    const undef = stylesViolations.filter(
      (v) => v.rule === 'styles/undefined-class',
    );

    // 1. The near-miss typo still fires as a violation, with a rename hint.
    const typo = undef.find((v) => v.message.includes('real-crad'));
    expect(typo, 'expected a typo violation for real-crad').toBeDefined();
    expect(typo!.message).toContain('real-card');

    // 2. The typo violation carries the unread source as incomplete-definition
    //    context (Spec 45 R5) — "not found" reads as "not found in any *read*
    //    stylesheet", not "does not exist".
    const details = typo!.details as
      | { incompleteDefinitions?: string[] }
      | string
      | undefined;
    expect(details, 'expected the typo to carry details').toBeDefined();
    expect(typeof details).toBe('object');
    const ctx = (details as { incompleteDefinitions?: string[] }).incompleteDefinitions;
    expect(ctx, 'expected details.incompleteDefinitions').toBeDefined();
    expect(
      ctx!.some((s) => s.includes('theme.sass')),
      `expected incompleteDefinitions to name theme.sass, got: ${JSON.stringify(ctx)}`,
    ).toBe(true);

    // 3. The far-away class is a coverage gap — a diagnostic, never a violation.
    const farViolation = undef.find((v) =>
      v.message.includes('never-defined-anywhere'),
    );
    expect(
      farViolation,
      'expected never-defined-anywhere to NOT be a severity-ladder violation',
    ).toBeUndefined();

    const diagnostics = result.metadata?.diagnostics ?? [];
    const gap = diagnostics.find(
      (d: any) =>
        d.kind === 'undefined-class-not-found' &&
        d.message.includes('never-defined-anywhere'),
    );
    expect(gap, 'expected an undefined-class-not-found diagnostic').toBeDefined();
  });
});

describe('undefined-class asks the project\'s Tailwind setup before calling a class missing', () => {
  let testDir: string;

  afterEach(async () => {
    if (testDir) await rm(testDir, { recursive: true, force: true });
  });

  it('a utility the Tailwind theme expands is defined, with tailwindcss not installed', async () => {
    testDir = await mkdtemp(path.join(tmpdir(), 'ca-undef-theme-'));
    await mkdir(path.join(testDir, 'src'), { recursive: true });
    // No node_modules: the compile probe can't run. `text-brand` is one letter
    // from the stylesheet's `text-brant` but the theme's `brand` colour makes
    // it a utility; `text-bramd` is in neither and is a typo of `text-brant`.
    await writeFile(path.join(testDir, 'package.json'), JSON.stringify({ name: 'tw', devDependencies: { tailwindcss: '3' } }), 'utf-8');
    await writeFile(path.join(testDir, 'tailwind.config.js'), "module.exports = {\n  content: ['./src/**/*.tsx'],\n  theme: { colors: { brand: '#336699' } },\n};\n", 'utf-8');
    await writeFile(path.join(testDir, 'src', 'Card.tsx'), cardTsx(['text-brand', 'text-bramd']), 'utf-8');
    await writeFile(path.join(testDir, 'src', 'styles.css'), '.text-brant { color: red; }\n', 'utf-8');

    const result = await runAudit({ projectRoot: testDir });
    const flagged = (result.analyzerResults['styles']?.violations ?? [])
      .filter((v) => v.rule === 'styles/undefined-class')
      .map((v) => `${(v.message.match(/"([^"]+)"/) ?? [])[1]} -> ${v.message.includes('text-brant') ? 'text-brant' : '?'}`)
      .sort();

    expect(flagged).toEqual(['text-bramd -> text-brant']);
  });

  it('a built-in Tailwind utility is valid, even one letter from a defined class', async () => {
    testDir = await mkdtemp(path.join(tmpdir(), 'ca-undef-tw-'));
    await mkdir(path.join(testDir, 'src'), { recursive: true });
    // `container` is one letter from the stylesheet's `containe`, so without
    // the setup's answer (a built-in utility) it would be flagged as a typo of
    // it. `containr` has no such answer and is flagged.
    await writeFile(path.join(testDir, 'src', 'Card.tsx'), cardTsx(['container', 'containr']), 'utf-8');
    await writeFile(path.join(testDir, 'src', 'styles.css'), '.containe { color: red; }\n', 'utf-8');

    const result = await runAudit({ projectRoot: testDir });
    const flagged = (result.analyzerResults['styles']?.violations ?? [])
      .filter((v) => v.rule === 'styles/undefined-class')
      .map((v) => (v.message.match(/"([^"]+)"/) ?? [])[1])
      .sort();

    expect(flagged).toEqual(['containr']);
  });
});
