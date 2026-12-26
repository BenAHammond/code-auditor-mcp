/**
 * How the audit reads CSS and SCSS, shown through three things it reports:
 * - a no-raw-values invariant names each declaration it read (property,
 *   value, line), so which lines it names says which declarations were found;
 * - undefined-class judges a component's class usages against the classes the
 *   stylesheets define, so an exact-name usage raises nothing exactly when the
 *   name counts as defined;
 * - declaration-set similarity names both blocks' selector contexts, so a
 *   block paired with a reference block shows the context it was read under,
 *   and blocks pair only within one @-rule context, so a block
 *   pairing inside `@media` and not with its twin outside shows the context kept.
 *
 * Integration suite — real runAudit() + WASM.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

/** The properties the invariant watches: only the declaration fixture sets them. */
const WATCHED = ['color', 'opacity', 'display', 'font-size', 'apply'];

/** Declarations after @-rules, inside @media/@keyframes/@layer/@supports, @apply, and back-to-back rules. */
const DECLARATIONS_CSS = [
  '.foo { color: red; }',
  '',
  '',
  '@media (min-width: 768px) {',
  '  .bar { color: blue; }',
  '}',
  '@import url("base.css");',
  '.after-import { color: green; }',
  '@keyframes fade {',
  '  from { opacity: 0; }',
  '  to { opacity: 1; }',
  '}',
  '.card { @apply rounded-lg shadow-md; }',
  '.btn {',
  '  @apply px-4 py-2;',
  '  color: white;',
  '}',
  '@layer components {',
  '  .layered {',
  '    @apply rounded;',
  '  }',
  '}',
  '@media screen {',
  '  @media (min-width: 1px) {',
  '    .deep { font-size: 16px; }',
  '  }',
  '}',
  '@supports (display: grid) {',
  '  .grid { display: grid; }',
  '}',
  '.a{color:aqua}.b{color:navy}',
  '',
].join('\n');

/** Classes beside comments and pseudo-classes (CSS). */
const CLASSES_CSS = [
  '/* .comment-class { color: red; } */',
  '.actual-class { margin: 1px; }',
  '.real /* .fake */ { margin: 2px; }',
  '.btn2:hover { margin: 3px; }',
  '',
].join('\n');

/** Five declarations, distinct per set, so only the blocks meant to pair share them. */
const block = (k: number): string =>
  `margin: ${k}0px; padding: ${k}1px; width: ${k}2px; height: ${k}3px; min-width: ${k}4px;`;

/** Selector contexts in CSS: a list, a descendant chain, a rule right after a brace, a comment inside a selector, and @media (only same-context rules pair). */
const SIMILAR_CSS = [
  `.ref1 { ${block(1)} }`,
  `.s1, .s2 { ${block(1)} }`,
  `.ref2 { ${block(2)} }`,
  `.nav .item:hover .label { ${block(2)} }`,
  `.ref3 { ${block(3)} }.after-brace { ${block(3)} }`,
  `@media (min-width: 9px) { .ref4 { ${block(4)} } .in-media { ${block(4)} } }`,
  `.outside-media { ${block(4)} }`,
  `.ref9 { ${block(9)} }`,
  `.commented /* .ghost */, .also { ${block(9)} }`,
  '',
].join('\n');

/** SCSS: comments, `&` suffixes (BEM), `&.modifier`, an orphan `&`, and `&` pseudo-classes. */
const NEST_SCSS = [
  '// class="phantom-class" and .commented-out',
  '/* class="also-phantom" .draft-style */',
  '.form-group {',
  '  margin: 5px;',
  '  &-header { margin: 6px; }',
  '}',
  '.block {',
  '  &__element {',
  '    &--modifier { margin: 7px; }',
  '  }',
  '}',
  '.big {',
  '  &--large { margin: 8px; }',
  '  &.primary { margin: 9px; }',
  '}',
  '&-orphan { margin: 10px; }',
  `.ref5 { ${block(5)} }`,
  `.panel { background: white; &-header { ${block(5)} } }`,
  `.ref6 { ${block(6)} }`,
  `.btn3 { &:hover { ${block(6)} } }`,
  `.ref7 { ${block(7)} }`,
  `.btn4 { &:focus { &:not(:focus-visible) { ${block(7)} } } }`,
  '',
].join('\n');

/** Exact class names the stylesheets define. */
const DEFINED = ['actual-class', 'real', 'btn2', 'form-group', 'form-group-header', 'block', 'block__element',
  'block__element--modifier', 'big', 'big--large'];
/** Names that appear only in comments, as pseudo-classes, or behind an unresolvable `&`. */
const NOT_DEFINED = ['comment-class', 'fake', 'hover', 'phantom-class', 'also-phantom', 'commented-out', 'draft-style',
  'primary', 'orphan', '-orphan'];

/** A component using each class on its own line. */
const APP_TSX = [
  '/** Every class once. */',
  'export const App = () => (',
  '  <>',
  ...[...DEFINED, ...NOT_DEFINED].map((c) => `    <div className="${c}">x</div>`),
  '  </>',
  ');',
  '',
].join('\n');

interface Reading {
  /** `line property=value` per watched declaration in declarations.css. */
  readonly declarations: string[];
  /** Class names undefined-class reported (as a near miss or as not found). */
  readonly undefinedClasses: Set<string>;
  /** Similar block pairs, as `contextA & contextB` sorted within the pair. */
  readonly similarPairs: string[];
  /** Each similar pair's message, by pair. */
  readonly similarMessages: Map<string, string>;
}

let dir: string;
let reading: Reading;

/** Runs the audit on the fixture and collects the three readings. */
async function read(): Promise<Reading> {
  dir = await mkdtemp(join(tmpdir(), 'ca-stylesheet-'));
  const files: Record<string, string> = {
    '.codeauditor.json': JSON.stringify({ rules: [{ id: 'raw', kind: 'no-raw-values', severity: 'severe', properties: WATCHED }] }),
    'src/declarations.css': DECLARATIONS_CSS,
    'src/classes.css': CLASSES_CSS,
    'src/similar.css': SIMILAR_CSS,
    'src/nest.scss': NEST_SCSS,
    'src/App.tsx': APP_TSX,
  };
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(dir, rel, '..'), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
  const violations = Object.values(result.analyzerResults ?? {}).flatMap((a) => a.violations ?? []);
  const declarations = violations
    .filter((v) => v.rule === 'raw' && v.file.endsWith('declarations.css'))
    .map((v) => {
      const m = /CSS property "([^"]+)" has raw value "([^"]*)"/.exec(v.message);
      return `${v.line} ${m?.[1]}=${m?.[2]}`;
    })
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b));
  const undefinedClasses = new Set<string>();
  for (const v of violations.filter((x) => x.rule === 'styles/undefined-class')) {
    const m = /Class "([^"]+)"/.exec(v.message);
    if (m) undefinedClasses.add(m[1]);
  }
  for (const d of result.metadata?.diagnostics ?? []) {
    if (d.kind === 'undefined-class-not-found') undefinedClasses.add(String(d.details?.className));
  }
  const similarMessages = new Map<string, string>();
  for (const v of violations.filter((x) => x.rule === 'styles/declaration-set-similarity')) {
    similarMessages.set(String(v.symbol).split(' & ').sort().join(' & '), v.message);
  }
  const similarPairs = [...similarMessages.keys()].sort();
  return { declarations, undefinedClasses, similarPairs, similarMessages };
}

describe('how the audit reads CSS and SCSS', () => {
  beforeAll(async () => {
    initializeLanguages();
    await initParsers();
    reading = await read();
  }, 180_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('finds each declaration after @-rules, inside nested @-rules, in @apply, and in back-to-back rules', () => {
    expect(reading.declarations).toEqual([
      '1 color=red',
      '5 color=blue',
      '8 color=green',
      '10 opacity=0',
      '11 opacity=1',
      '13 apply=rounded-lg shadow-md',
      '15 apply=px-4 py-2',
      '16 color=white',
      '20 apply=rounded',
      '25 font-size=16px',
      '29 display=grid',
      '31 color=aqua',
      '31 color=navy',
    ]);
  });

  it('defines the classes selectors name, resolving SCSS `&` suffixes through every level', () => {
    expect(DEFINED.filter((c) => reading.undefinedClasses.has(c))).toEqual([]);
  });

  it('defines no class from a comment, a pseudo-class, an `&.modifier` or an orphan `&`', () => {
    expect(NOT_DEFINED.filter((c) => !reading.undefinedClasses.has(c))).toEqual([]);
  });

  it('reads each block under its selector, with `&` resolved and @-rule context kept apart', () => {
    expect(reading.similarPairs).toEqual([
      '.after-brace & .ref3',
      '.btn3:hover & .ref6',
      '.btn4:focus:not(:focus-visible) & .ref7',
      '.commented, .also & .ref9',
      '.in-media & .ref4',
      '.nav .item:hover .label & .ref2',
      '.panel-header & .ref5',
      '.ref1 & .s1, .s2',
    ]);
  });

  it('counts each declaration of a one-line rule once: two five-declaration rules share five', () => {
    expect(reading.similarMessages.get('.ref1 & .s1, .s2')).toContain('have the same 5 declarations');
  });
});
