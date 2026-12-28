/**
 * token-bypass names the one replacement that fits where the raw value is,
 * end to end: the theme's utility class (variants kept, DEFAULT as the bare
 * utility) in place of a Tailwind arbitrary-value class, `theme(…)` in a
 * stylesheet, var() inside the brackets when a variable has no utility; and
 * it offers only tokens the file's own package declares. They replace
 * stylesTokenReplacement.
 */
import type { CaseSample, CaseSamples } from './types.js';

/** A Tailwind v3 config at the project root with `theme`. */
const v3 = (theme: string): Record<string, string> => ({ '../tailwind.config.js': `module.exports = {\n  content: ['./src/**/*.tsx'],\n  theme: {\n    extend: ${theme},\n  },\n};\n` });

const PANEL_V3 = v3("{ borderRadius: { panel: '14px' } }");
const THEME_V4 = { 'index.css': '@import "tailwindcss";\n@theme {\n  --radius-panel: 14px;\n}\n' };

/** A component whose root element carries `classes`. */
const card = (classes: string): string => `export const Card = () => <div className="overflow-hidden ${classes} border">x</div>;\n`;

/** A token-bypass case in its own project. */
const bypass = (name: string, path: string, code: string, files: Record<string, string>, more: Partial<CaseSample> = {}): CaseSample =>
  ({ name, path, code, files, ownProject: true, ...more });

/** The package.json of the app every case below names. */
const APP_MANIFEST = '{"name":"app"}';

/** The brand token and a page repeating its value. */
const BRAND_TOKENS = ':root {\n  --brand: #3355ff;\n}\n';
const BRAND_PAGE = '.x {\n  color: #3355ff;\n}\n';

const BRAND = { 'app/package.json': APP_MANIFEST, 'app/tokens.css': BRAND_TOKENS, 'app/page.css': BRAND_PAGE };
const MEMO = '.y {\n  color: #3355ff;\n}\n';

/** An app declaring a spacing token, beside a separate Jekyll site. */
const GAP_APP = {
  'app/package.json': APP_MANIFEST, 'app/src/tokens.css': ':root {\n  --gap-sm: 3px;\n}\n',
  'site/Gemfile': "source 'https://rubygems.org'\n",
};

/** The brand token declared at a repo root that is itself a package. */
const ROOT_BRAND = { 'package.json': APP_MANIFEST, 'tokens.css': BRAND_TOKENS, 'page.css': BRAND_PAGE };

/** A token whose dark theme overrides its base value. */
const THEMED_INK = { 'tokens.css': ':root {\n  --ink: #354150;\n}\n\n.dark {\n  --ink: white;\n}\n' };

/** A page using raw white, the value of every dark override below. */
const WHITE_PAGE = '.x {\n  color: white;\n}\n';
/** A page repeating the ink token's value, and what token-bypass tells it. */
const INK_PAGE = '.y {\n  color: #eef4f9;\n}\n';
/** A stylesheet whose base token is the ink colour. */
const INK_ROOT = ':root {\n  --ink: #eef4f9;\n}\n';
const OFFERS_INK = { count: 1, mentions: ['var(--ink)'] };

/** Token cases by rule ID. */
export const TOKEN_CASES: CaseSamples = {
  'styles/token-bypass': {
    invalid: [
      bypass('in a class attribute: the theme utility class in place of the arbitrary-value class (v3 config)', 'Card.tsx', card('rounded-[14px]'), PANEL_V3,
        { count: 1, mentions: ['Replace the class `rounded-[14px]` with `rounded-panel`'] }),
      bypass('the utility class keeps its variant', 'Card.tsx', card('hover:rounded-[14px]'), PANEL_V3,
        { count: 1, mentions: ['Replace the class `hover:rounded-[14px]` with `hover:rounded-panel`'] }),
      bypass('a nested theme key becomes a dashed utility', 'Card.tsx', card('bg-[#fafafa]'), v3("{ colors: { cc: { card: '#fafafa' } } }"),
        { count: 1, mentions: ['with `bg-cc-card`'] }),
      bypass('a DEFAULT theme key is the bare utility', 'Card.tsx', card('rounded-[9px]'), v3("{ borderRadius: { DEFAULT: '9px' } }"),
        { count: 1, mentions: ['Replace the class `rounded-[9px]` with `rounded`'] }),
      bypass('in a stylesheet: theme(), not a utility class', 'card.css', '.card {\n  border-radius: 14px;\n}\n', PANEL_V3,
        { count: 1, mentions: ['Replace "14px" with `theme(borderRadius.panel)`'] }),
      bypass('a v4 @theme declared in the package is offered to its classes', 'Card.tsx', card('rounded-[14px]'), THEME_V4,
        { count: 1, mentions: ['Replace the class `rounded-[14px]` with `rounded-panel`'] }),
      bypass('a CSS variable with no utility: var() inside the class brackets', 'Row.tsx',
        'export const Row = () => <p className="leading-[1.4]">x</p>;\n', { 'tokens.css': ':root {\n  --text-meta--line-height: 1.4;\n}\n' },
        { count: 1, mentions: ['Replace the class `leading-[1.4]` with `leading-[var(--text-meta--line-height)]`'] }),
      bypass('the same class in two ternary arms is two places, each reported at its own line', 'Row.tsx',
        'export const Row = ({ a }: { a: boolean }) => (\n  <p\n    className={\n      a\n        ? "flex leading-[1.4]"\n        : "block leading-[1.4]"\n    }\n  >x</p>\n);\n',
        { 'tokens.css': ':root {\n  --text-meta--line-height: 1.4;\n}\n' }, { count: 2 }),
      bypass('a file in the package that declares the token is told; a separate package in the same repo is not', 'site/memo.css', MEMO,
        { ...BRAND, 'site/package.json': '{"name":"site"}' }, { count: 1, mentions: ['--brand'] }),
      bypass('a second file in the declaring package is told too', 'app/memo.css', MEMO, BRAND, { count: 2 }),
      bypass('a separate site under the root package, with its own Gemfile, is not told the root\'s tokens', 'site/memo.css', MEMO,
        { ...ROOT_BRAND, 'site/Gemfile': "source 'https://rubygems.org'\n" }, { count: 1 }),
      bypass('a go.mod marks a separate project too', 'tools/report/memo.css', MEMO,
        { ...ROOT_BRAND, 'tools/report/go.mod': 'module example.com/report\n\ngo 1.22\n' }, { count: 1 }),
      bypass('the app\'s own stylesheet is told the app\'s spacing token', 'app/src/page.css', '.p {\n  inset: 3px;\n}\n',
        GAP_APP, { count: 1, mentions: ['var(--gap-sm)'] }),
      bypass('a stylesheet in a plain subdirectory of the declaring package is told', 'site/memo.css', MEMO, ROOT_BRAND, { count: 2 }),
      bypass('a raw value equal to a themed token\'s base value is told', 'page.css', '.y {\n  color: #354150;\n}\n', THEMED_INK,
        { count: 1, mentions: ['--ink'] }),
      bypass('a token defined only under a theme selector still matches', 'page.css', '.y {\n  color: #0a0b0c;\n}\n',
        { 'tokens.css': '.dark {\n  --night: #0a0b0c;\n}\n' }, { count: 1, mentions: ['--night'] }),
      bypass('a token declared in an SCSS stylesheet is offered', 'page.css', INK_PAGE,
        { 'tokens.scss': INK_ROOT }, OFFERS_INK),
      bypass('an SCSS rule repeating a token its theme.scss declares', 'card.scss', INK_PAGE,
        { 'theme.scss': INK_ROOT }, OFFERS_INK),
      bypass('a Vue style block repeating a token it declares on its own selector', 'Card.vue',
        '<template><div class="uses" /></template>\n<style>\n.tokens {\n  --ink: #eef4f9;\n}\n.uses {\n  color: #eef4f9;\n}\n</style>\n', {}, OFFERS_INK),
      bypass('a token declared in a Vue component\'s style block is offered', 'page.css', INK_PAGE,
        { 'App.vue': '<template><div /></template>\n<style>\n:root {\n  --ink: #eef4f9;\n}\n</style>\n' }, OFFERS_INK),
      bypass('Svelte\'s :global(:root) declares a base token', 'page.css', INK_PAGE,
        { 'App.svelte': '<div />\n<style>\n:global(:root) {\n  --ink: #eef4f9;\n}\n</style>\n' }, OFFERS_INK),
      bypass('a nested dark override leaves the base token in place', 'page.css', INK_PAGE,
        { 'App.vue': '<template><div /></template>\n<style lang="scss">\n:root {\n  --ink: #eef4f9;\n  [data-theme=\'dark\'] & {\n    --ink: white;\n  }\n}\n</style>\n' }, OFFERS_INK),
      bypass('a raw value after an interpolation holding braces in a styled body is still read', 'Card.tsx',
        "import styled from 'styled-components';\nexport const Card = styled.div`\n  &:hover {\n    color: ${({ theme }) => theme.fg};\n    border-color: #eef4f9;\n  }\n`;\n",
        { 'tokens.css': INK_ROOT }, OFFERS_INK),
      bypass('a global style token after a destructured interpolation in the same rule is offered', 'page.css', INK_PAGE,
        { 'Global.tsx': "import { createGlobalStyle } from 'styled-components';\nexport const Global = createGlobalStyle`\n  :root {\n    --accent: ${({ theme }) => theme.accent};\n    --ink: #eef4f9;\n  }\n`;\n" }, OFFERS_INK),
      bypass('a global style token after an interpolation holding a brace in a string is offered', 'page.css', INK_PAGE,
        { 'Global.tsx': "import { createGlobalStyle } from 'styled-components';\nexport const Global = createGlobalStyle`\n  :root {\n    --open: ${(p) => (p.open ? '{' : '')};\n    --ink: #eef4f9;\n  }\n`;\n" }, OFFERS_INK),
      bypass('a comment holding a semicolon above :root leaves it a base token', 'page.css', INK_PAGE,
        { 'App.vue': '<template><div /></template>\n<style>\n/* Design tokens; generated */\n:root {\n  --ink: #eef4f9;\n}\n</style>\n' }, OFFERS_INK),
      bypass('a token declared in a global style component is offered', 'page.css', INK_PAGE,
        { 'Global.tsx': "import { createGlobalStyle } from 'styled-components';\nexport const Global = createGlobalStyle`\n  :root {\n    --ink: #eef4f9;\n  }\n`;\n" },
        OFFERS_INK),
    ],
    valid: [
      bypass('a raw value equal only to a nested dark override is not that token', 'page.css', WHITE_PAGE,
        { 'App.vue': '<template><div /></template>\n<style lang="scss">\n:root {\n  --ink: #354150;\n  [data-theme=\'dark\'] & {\n    --bg: black;\n    --ink: white;\n  }\n}\n</style>\n' }),
      bypass('nor one equal only to a value set under a nested @media', 'page.css', WHITE_PAGE,
        { 'App.vue': '<template><div /></template>\n<style lang="scss">\n:root {\n  --ink: #354150;\n  @media (prefers-color-scheme: dark) {\n    & {\n      --ink: white;\n    }\n  }\n}\n</style>\n' }),
      bypass('nor one equal only to Svelte\'s :global(.dark) override of a :global(:root) token', 'page.css', WHITE_PAGE,
        { 'App.svelte': '<div />\n<style>\n:global(:root) {\n  --ink: #354150;\n}\n:global(.dark) {\n  --ink: white;\n}\n</style>\n' }),
      bypass('nor one equal only to a dark override in a global style after an interpolation', 'page.css', WHITE_PAGE,
        { 'Global.tsx': "import { createGlobalStyle } from 'styled-components';\nexport const Global = createGlobalStyle`\n  :root {\n    --ink: #354150;\n  }\n  @media (prefers-color-scheme: dark) {\n    body {\n      color: ${({ theme }) => theme.ink};\n    }\n    :root {\n      --ink: white;\n    }\n  }\n`;\n" }),
      bypass('nor one equal only to a value set under @container', 'page.css', WHITE_PAGE,
        { 'tokens.css': ':root {\n  --ink: #354150;\n}\n@container (min-width: 40em) {\n  :root {\n    --ink: white;\n  }\n}\n' }),
      bypass('a custom property in one styled component\'s body is not a project token', 'page.css', '.x {\n  color: #0a0b0c;\n}\n',
        { 'Row.tsx': "import styled from 'styled-components';\nexport const Row = styled.div`\n  --ink: #0a0b0c;\n  color: var(--ink);\n`;\n" }),
      bypass('a raw value equal only to a .dark override in a Vue style block is not that token', 'page.css', WHITE_PAGE,
        { 'App.vue': '<template><div /></template>\n<style>\n:root {\n  --ink: #354150;\n}\n.dark {\n  --ink: white;\n}\n</style>\n' }),
      bypass('a separate Jekyll site (its own Gemfile) is not told the app\'s spacing token', 'site/memo.css', '.m {\n  inset: 3px;\n}\n', GAP_APP),
      bypass('a raw value equal only to a token\'s .dark override is not that token', 'page.css', '.x {\n  background-color: white;\n}\n', THEMED_INK),
      bypass('nor one equal only to its prefers-color-scheme override', 'page.css', '.x {\n  background-color: white;\n}\n',
        { 'tokens.css': ':root {\n  --ink: #354150;\n}\n\n@media (prefers-color-scheme: dark) {\n  :root {\n    --ink: white;\n  }\n}\n' }),
    ],
  },
};
