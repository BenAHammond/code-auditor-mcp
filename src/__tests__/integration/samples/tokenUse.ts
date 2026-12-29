/**
 * How declarations use the project's tokens, end to end: token-bypass names
 * the token of the property's own kind and never flags a var() reference or
 * an alias; off-scale judges against a scale of numbered or role-named steps,
 * not named component sizes; mechanism-fragmentation ignores declarations
 * that reference a token and names each mechanism's count and the odd one
 * out. They replace stylesTokenBypass.
 */
import type { CaseSample, CaseSamples } from './types.js';

/** A tokens.css declaring `vars` on :root. */
const rootVars = (vars: ReadonlyArray<[string, string]>): Record<string, string> =>
  ({ 'tokens.css': `:root {\n${vars.map(([n, v]) => `  ${n}: ${v};`).join('\n')}\n}\n` });

/** A stylesheet setting `property: value` on one rule per value. */
const sheet = (property: string, ...values: string[]): string => values.map((v, i) => `.r${i} {\n  ${property}: ${v};\n}\n`).join('');

/** A case in its own project. */
const own = (name: string, path: string, code: string, files: Record<string, string>, more: Partial<CaseSample> = {}): CaseSample =>
  ({ name, path, code, files, ownProject: true, ...more });

/** An off-scale case counting every declaration. */
const scaled = (name: string, path: string, code: string, files: Record<string, string>, more: Partial<CaseSample> = {}): CaseSample =>
  own(name, path, code, files, { config: { styles: { offScaleMinDeclarations: 1 } }, ...more });

const BASE = rootVars([['--base', '#fff'], ['--alias', 'var(--base)']]);
const STEPS = rootVars(['4px', '8px', '12px', '16px', '20px'].map((v, i) => [`--space-${i + 1}`, v]));
const GAP_STEPS = rootVars([...['4px', '8px', '12px', '16px'].map((v, i): [string, string] => [`--space-${i + 1}`, v]), ['--space-gap', '3px']]);
const ROLES = rootVars([['--text-caption', '0.75rem'], ['--text-small', '0.8125rem'], ['--text-body', '0.9375rem'], ['--text-title', '1.1875rem']]);
const TAILWIND = { '../tailwind.config.js': "module.exports = {\n  content: ['./src/**/*.tsx'],\n  theme: { extend: {} },\n};\n" };

/** Token-use cases by rule ID. */
export const TOKEN_USE_CASES: CaseSamples = {
  'styles/token-bypass': {
    valid: [
      own('a var() reference to a token, with or without a fallback, is not a bypass', 'page.css', sheet('color', 'var(--base)', 'var(--base, #fff)'), BASE),
      own('a token of another kind is not what the property bypassed', 'page.css', sheet('border-radius', '9px'), rootVars([['--row-pad-x', '9px']])),
    ],
    invalid: [
      own('a raw literal names the token defined as that value, in any spelling, never its alias', 'page.css', sheet('color', '#fff', '#FFFFFF'), BASE,
        { count: 2, mentions: ['`var(--base)`'] }),
      own('says what to write instead, and the dismiss path for a coincidence', 'page.css', sheet('border-radius', '9px'), rootVars([['--radius-card', '9px']]),
        { count: 1, mentions: ['"9px" for "border-radius"', 'Replace "9px" with `var(--radius-card)`', 'dismiss this finding with that reason'] }),
      own('the token of the property\'s kind is named when another kind holds the same value', 'page.css', sheet('border-radius', '9px'),
        rootVars([['--row-pad-x', '9px'], ['--radius-control', '9px']]), { count: 1, mentions: ['`var(--radius-control)`'] }),
      own('a border width names the width token, not a radius of the same value', 'page.css', sheet('border-left-width', '4px'),
        rootVars([['--girder-width', '4px'], ['--radius-sm', '4px']]), { count: 1, mentions: ['`var(--girder-width)`'] }),
      own('a JSX camelCase property has the kind of its CSS name', 'Box.tsx',
        "export const Box = () => <div style={{ borderRadius: '9px' }}>x</div>;\n", rootVars([['--row-pad-x', '9px'], ['--radius-control', '9px']]),
        { count: 1, mentions: ['`var(--radius-control)`'] }),
      own('a token of no known kind still matches', 'page.css', sheet('color', '#123456'), rootVars([['--brand', '#123456']]),
        { count: 1, mentions: ['`var(--brand)`'] }),
      own('a shorthand is named as written (inset), one finding, not its longhand sides', 'page.css', sheet('inset', '3px'), rootVars([['--row-margin-y', '3px']]),
        { count: 1, mentions: ['Token bypass: "3px" for "inset"', 'Replace "3px" with `var(--row-margin-y)`'] }),
      own('a side written alone keeps its own name', 'page.css', sheet('top', '3px'), rootVars([['--row-margin-y', '3px']]),
        { count: 1, mentions: ['Token bypass: "3px" for "top"'] }),
    ],
  },
  'styles/off-scale': {
    valid: [
      scaled('named component sizes are not a scale', 'app.css', sheet('margin-top', '8px'), rootVars([['--spacing-app-tabs', '41px'], ['--spacing-app-header', '3.5rem']])),
      scaled('a value equal to a named spacing token is the project\'s own', 'app.css', sheet('margin-top', '3px'), GAP_STEPS),
      scaled('a value referencing a token is not judged', 'app.css', sheet('margin-top', 'var(--space-odd)'), STEPS),
      scaled('a typography scale named by role is a scale: its sizes are on it', 'app.css', sheet('font-size', '12px', '13px'), ROLES),
      scaled('a metric length equal to a step once converted is on the scale', 'app.css', sheet('margin-top', '2.54mm'),
        rootVars(['4.8px', '9.6px', '14.4px', '19.2px'].map((v, i) => [`--space-${i + 1}`, v]))),
    ],
    invalid: [
      scaled('a scale of numbered steps judges, naming the nearest steps', 'app.css', sheet('margin-top', '13px'), STEPS,
        { count: 1, mentions: ['Nearest scale values: var(--space-3) (12px) or var(--space-4) (16px)'] }),
      scaled('beside a named spacing token, a value between steps is still off', 'app.css', sheet('margin-top', '5px'), GAP_STEPS,
        { count: 1, mentions: ['Nearest scale values: var(--space-1) (4px) or var(--space-2) (8px)'] }),
      scaled('beyond the largest step names that end, not one value twice', 'app.css', sheet('margin-top', '28px'), STEPS,
        { count: 1, mentions: ['It is above the largest scale value, var(--space-5) (20px).'] }),
      scaled('a shorthand is one finding under the property as written, not one per side', 'app.css', sheet('margin', '13px'), STEPS,
        { count: 1, mentions: ['Off-scale "margin" value: "13px" (13px)', 'Nearest scale values: var(--space-3) (12px) or var(--space-4) (16px)'] }),
      scaled('a shorthand with two off-scale values is one finding naming each', 'app.css', sheet('padding', '13px 5px'), STEPS,
        { count: 1, mentions: ['Off-scale "padding" values: "13px" (13px; Nearest scale values: var(--space-3) (12px) or var(--space-4) (16px)), "5px" (5px; Nearest scale values: var(--space-1) (4px) or var(--space-2) (8px))'] }),
      scaled('a role-named typography scale judges a size between its steps', 'app.css', sheet('font-size', '14px'), ROLES,
        { count: 1, mentions: ['Nearest scale values: var(--text-small) (13px) or var(--text-body) (15px)'] }),
      scaled('a metric length off the scale prints its px size rounded', 'app.css', sheet('margin-top', '1mm'), STEPS,
        { count: 1, mentions: ['Off-scale "margin-top" value: "1mm" (3.7795px)'] }),
    ],
  },
  'styles/mechanism-fragmentation': {
    valid: [
      own('a declaration that references a token is not a fragmenting mechanism', 'Card.tsx',
        "import './app.css';\nexport const Card = () => <div className=\"x pt-2\" style={{ paddingTop: '8px' }}>x</div>;\n",
        { ...TAILWIND, 'app.css': '.x {\n  padding-top: 8px;\n}\n' }),
    ],
    invalid: [
      own('the value set raw through three mechanisms, named in its normalized form with each count', 'Avatar.tsx',
        "import './app.css';\nexport const Avatar = () => <div className=\"x h-[24px]\" style={{ height: 24 }}>x</div>;\n",
        { ...TAILWIND, 'app.css': '.x {\n  height: 24px;\n}\n', 'Other.tsx': 'export const Other = () => <span style={{ height: 24 }}>y</span>;\n' },
        { count: 1, mentions: ['Mechanism fragmentation: "height: 24px" is applied through 3 mechanisms (inline 2, css 1, tailwind 1).',
          'Pick one mechanism for "height: 24px"', 'dismiss this finding with that reason'] }),
      own('anchors at the odd mechanism out and says where to move it', 'Modal.tsx',
        "export const Modal = () => <div style={{ display: 'flex' }}>m</div>;\n",
        { ...TAILWIND,
          'app.css': Array.from({ length: 5 }, (_, i) => `.c${i} {\n  display: flex;\n}\n`).join(''),
          'Panel.tsx': `export const Panel = () => (\n  <div>\n${Array.from({ length: 7 }, (_, i) => `    <p className="flex">${i}</p>`).join('\n')}\n  </div>\n);\n` },
        { count: 1, mentions: ['(tailwind 7, css 5, inline 1)', 'Write the inline use (', 'Modal.tsx:1) through tailwind, as the other 7 are.'] }),
    ],
  },
};
