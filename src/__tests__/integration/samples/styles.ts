/**
 * Style decisions end to end: declaration-set-similarity pairs rules only in
 * one at-rule context and says how to merge them; off-scale reads the declared
 * font-size scale without Tailwind's companions, and judges a stylesheet by
 * the scale of its own package or of the tokens it uses. They replace
 * stylesDeclarationSetContext, stylesFontScaleCompanions and stylesScaleScope.
 */
import type { CaseSample, CaseSamples } from './types.js';

/** `decls` as an indented declaration block. */
const block = (decls: readonly string[], pad = '  '): string => decls.map((d) => `${pad}${d};`).join('\n');

const FIVE = ['color: #333', 'padding: 4px', 'margin: 8px', 'border: 0', 'font-weight: 600'];
const PALETTE = ['background: #111', 'color: #eee', 'border-color: #333', 'outline-color: #4af', 'caret-color: #888', 'accent-color: #4af'];
const TEN = [...FIVE, 'gap: 2px', 'inset: 0', 'outline: 0', 'opacity: 1', 'z-index: 1'];

/** A declaration-set-similarity case at a 5-declaration minimum, in its own project. */
const similar = (name: string, path: string, code: string, more: Partial<CaseSample> = {}): CaseSample =>
  ({ name, path, code, ownProject: true, config: { styles: { declarationSetMinDeclarations: 5 } }, ...more });

const SCALE = '@theme {\n  --text-body: 1rem;\n  --text-small: 0.75rem;\n}\n';
const SIZES = '.a { font-size: 0.9rem; }\n.b { font-size: 1rem; }\n';
const APP = { 'app/package.json': '{"name":"app"}', 'app/tokens.css': SCALE };

/** A spacing scale of 8px and 16px steps. */
const SPACING = { 'tokens.css': ':root {\n  --space-2: 8px;\n  --space-4: 16px;\n}\n' };

/** An off-scale case counting every declaration, in its own project. */
const offScale = (name: string, path: string, code: string, files: Record<string, string>, more: Partial<CaseSample> = {}): CaseSample =>
  ({ name, path, code, files, ownProject: true, config: { styles: { offScaleMinDeclarations: 1 } }, ...more });

/** Style cases by rule ID. */
export const STYLE_CASES: CaseSamples = {
  'styles/value-drift': {
    valid: [
      { name: 'colors a reader can tell apart are not drift', path: 'site/palette.css', ownProject: true,
        code: '.a { color: #333333; }\n.b { color: #333333; }\n.c { color: #ff0000; }\n' },
    ],
    invalid: [
      { name: 'a color one shade off the common one: the line and the color to use instead', path: 'site/drift.css', ownProject: true,
        code: '.a { color: #333333; }\n.b { color: #333333; }\n.c { color: #343434; }\n',
        count: 1, mentions: ['Color drift in "color": "#343434" is near-identical to "#333333" (used 2 times', 'Replace "#343434" with "#333333"'] },
    ],
  },
  'styles/declaration-set-similarity': {
    valid: [
      similar('a palette inside @media and its forced twin at top level are not one rule', 'site/memo.css',
        `@media (prefers-color-scheme: dark) {\n  :root:not([data-theme="light"]) {\n${block(PALETTE, '    ')}\n  }\n}\n:root[data-theme="dark"] {\n${block(PALETTE)}\n}\n`),
    ],
    invalid: [
      similar('two rules in one file: both lines, and a combined selector as the fix', 'site/pair.css',
        `.a {\n${block(FIVE)}\n}\n.b {\n${block(FIVE)}\n}\n`, {
          count: 1,
          mentions: ['Declaration-set similarity: ".a" (line 2) and ".b" (line 9) in this file have the same 5 declarations.',
            'a combined selector `.a, .b { … }`', 'code-audit dismiss <fingerprint>'] }),
      similar('counts declarations as written, not their longhands, when rules differ', 'site/near.css',
        `.a {\n${block(TEN)}\n}\n.b {\n${block([...TEN, 'cursor: pointer'])}\n}\n`, {
          count: 1, mentions: ['share 10 declarations (".a" has 10, ".b" has 11)'] }),
      similar('the same rule in two files: the other file and line, and that it is a copy', 'app/Home.module.css',
        `.card {\n${block(FIVE)}\n}\n`, {
          files: { 'templates/Home.module.css': `\n\n.card {\n${block(FIVE)}\n}\n` }, count: 1,
          mentions: ['have the same 5 declarations: the rule is copied between files.', 'Home.module.css:',
            'Keep the rule in one stylesheet and use it from the other', 'templates a generator copies out'] }),
    ],
  },
  'styles/off-scale': {
    invalid: [
      offScale('names the nearest tokens and says to use one, or add a token for a new size', 'page.css',
        '.a { font-size: 20px; }\n.b { font-size: 1.1875rem; }\n',
        { 'tokens.css': ':root {\n  --text-title: 1.1875rem;\n  --text-h2: 1.3125rem;\n  --text-body: 1rem;\n}\n' },
        { count: 1, mentions: [
          'Nearest scale values: var(--text-title) (19px) or var(--text-h2) (21px).',
          'Replace "20px" with `var(--text-title)` or `var(--text-h2)`, the project\'s nearest font-size scale tokens, rather than another raw number.',
          'If the design needs this size, add it to the scale as a token and use that.'] }),
      // Its @theme project is audited, in the same process, just before the
      // styles/undefined-class samples: they still fire only if nothing about
      // this project's Tailwind carries over (tailwind-state-leaks-between-audits).
      offScale('a Tailwind companion (--text-body--line-height) is not a scale step', 'page.css',
        '.a { font-size: 11px; }\n.b { font-size: 16px; }\n.c { font-size: 12px; }\n',
        { 'tokens.css': '@theme {\n  --text-body: 1rem;\n  --text-body--line-height: 1.5;\n  --text-small: 0.75rem;\n  --text-small--letter-spacing: 0.01em;\n}\n' },
        { count: 1, mentions: ['Off-scale "font-size" value: "11px" (11px) is not on the project\'s declared font-size scale. It is below the smallest scale value, var(--text-small) (12px).'] }),
      offScale('a stylesheet in the package that declares the scale is judged by it; one outside it is not', 'app/page.css', SIZES,
        { ...APP, 'site/memo.css': SIZES }, { count: 1 }),
      offScale('a stylesheet in another package that uses the scale\'s tokens is judged by it', 'web/ui.css',
        '.a { font-size: 0.9rem; }\n.b { font-size: var(--text-body); }\n', APP, { count: 1 }),
    ],
    valid: [
      offScale('a stylesheet in no package of the scale raises no off-scale finding', 'site/memo.css', SIZES, APP),
      offScale('12pt is exactly 16px, a step of the spacing scale', 'page.css', '.a { margin: 12pt; }\n.b { margin: 8px; }\n', SPACING),
      offScale('1.5em has no px size of its own, so it is not judged against the px scale', 'page.css', '.a { margin: 1.5em; }\n.b { margin: 8px; }\n', SPACING),
    ],
  },
};

/** A card component using `cls`, importing ./styles.css. */
const cardUsing = (cls: string): string =>
  `/** A card. */\nimport './styles.css';\nexport function Card() {\n  return <div className="${cls}">hi</div>;\n}\n`;

/**
 * The defined-classes catalog, shown through styles/undefined-class: a misspelt
 * class is reported naming the defined class it nearly matches, so the near
 * match is named only when the catalog harvested that definition. A class
 * inside @media, a class with an attribute selector, and a class beside
 * @keyframes percentages in a markup <style> are all harvested. Replaces the
 * defined-classes keyframes unit spec.
 */
export const DEFINED_CLASS_CASES: CaseSamples = {
  'styles/undefined-class': {
    invalid: [
      { name: 'a class defined inside @media is in the catalog', path: 'Card.tsx', ownProject: true,
        code: cardUsing('responsive-crad'), files: { 'styles.css': '@media (min-width: 600px) {\n  .responsive-card { display: block; }\n}\n' },
        count: 1, mentions: ['responsive-card'] },
      { name: 'a class with an attribute selector is in the catalog, and the decimal in its value is not a class', path: 'Card.tsx', ownProject: true,
        code: cardUsing('ratoi'), files: { 'styles.css': '.ratio[data-ratio="1.5"] { color: red; }\n.card { margin: 0.5rem; }\n' },
        count: 1, mentions: ['ratio'] },
      { name: 'a markup <style> class beside @keyframes percentages is in the catalog', path: 'Pulse.vue', ownProject: true,
        code: '<template>\n  <div class="plse">hi</div>\n</template>\n\n<style>\n@keyframes beat {\n  0% { opacity: 0; }\n  15.8% { opacity: 0.5; }\n  to { opacity: 1; }\n}\n.pulse { animation: beat 1s; }\n</style>\n',
        dependencies: { vue: '^3.0.0' }, count: 1, mentions: ['pulse'] },
    ],
  },
};
