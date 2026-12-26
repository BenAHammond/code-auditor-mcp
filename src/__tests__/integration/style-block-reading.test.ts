/**
 * How a style block's declarations are read, outside a stylesheet: a markup
 * `<style>` element and a CSS-in-JS template both go through one block reader.
 * A no-raw-values invariant over the properties used reports each declaration
 * it read (property, raw value, line), so the exact findings show:
 * - a comment is dropped wherever it sits (before, after, both sides of a
 *   declaration, or across several lines), and a commented-out declaration
 *   is never read;
 * - an unclosed comment drops the rest of its block (in markup and SCSS the
 *   whole rule is skipped: its closing brace can't be found past the comment);
 * - a shorthand is read as its four sides;
 * - a custom property keeps its `--` name, even after a multi-line comment, so
 *   it stays a token definition no-raw-values allows; a stripped prefix would
 *   surface as a plain `ink` property;
 * - each finding names the line its declaration is written on, after any
 *   number of comment lines.
 *
 * Integration suite — real runAudit() + WASM.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

const PROPERTIES = [
  'color', 'display', 'margin-top',
  'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  '--ink', '--brand-action', 'ink', 'brand-action',
];

const CARD_VUE = [
  '<template><div class="card">x</div></template>', // 1
  '<style>', // 2
  '.tokens {', // 3
  '  --ink: #eef4f9;', // 4
  '  /*', // 5
  '   * Back-compat: collapse the old accent system', // 6
  '   * into one identity.', // 7
  '   */', // 8
  '  --brand-action: #22d3ee;', // 9
  '  /* --ghost-token: #123456; */', // 10
  '}', // 11
  '.shorthand { padding: 8px; }', // 12
  '.before {', // 13
  '  /* foreground ink */', // 14
  '  color: #020202;', // 15
  '}', // 16
  '.after {', // 17
  '  color: #030303; /* the main text color */', // 18
  '  display: grid;', // 19
  '}', // 20
  '.both {', // 21
  '  /* stylelint-disable */ color: #040404; /* the ink */', // 22
  '  display: block;', // 23
  '}', // 24
  '.multi {', // 25
  '  color: #050505;', // 26
  '  /*', // 27
  '   * a long note', // 28
  '   */', // 29
  '  display: inline;', // 30
  '}', // 31
  '.wrapped {', // 32
  '  color: #060606;', // 33
  '  /* margin-top: 99px; */', // 34
  '  display: table;', // 35
  '}', // 36
  '.only { /* section */ /* another */ }', // 37
  '.empty {}', // 38
  '.unclosed {', // 39, never read
  '  /* never closes', // 40
  '  color: #070707;', // 41
  '  display: contents;', // 42
  '}', // 43
  '</style>', // 44
  '',
].join('\n');

const STYLED_TS = [
  "import styled from 'styled-components';",
  '',
  '/** A boxed panel. */',
  'export const Panel = styled.div`',
  '  /* the panel ink */',
  '  color: #0a0a0a;',
  '  /* margin-top: 77px; */',
  '  padding: 4px;',
  '`;',
  '', // 10
  '/** A label whose comment never closes. */',
  'export const Label = styled.span`',
  '  color: #0c0c0c;', // 13
  '  /*',
  '  display: grid;',
  '`;',
  '',
].join('\n');

const THEME_SCSS = [
  '$gap: 2px;', // 1
  '.panel {', // 2
  '  /*', // 3
  '   * spacing note', // 4
  '   */', // 5
  '  color: #0b0b0b;', // 6
  '  .title { display: flex; }', // 7
  '}', // 8
  '',
].join('\n');

let dir: string;
let found: string[];

describe('reading a style block', () => {
  beforeAll(async () => {
    initializeLanguages();
    await initParsers();
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ca-style-block-')));
    const files: Record<string, string> = {
      'package.json': JSON.stringify({ name: 'blocks', dependencies: { 'styled-components': '^6.0.0', vue: '^3.0.0' } }),
      '.codeauditor.json': JSON.stringify({ rules: [{ id: 'raw', kind: 'no-raw-values', severity: 'severe', properties: PROPERTIES }] }),
      'src/Card.vue': CARD_VUE,
      'src/Panel.ts': STYLED_TS,
      'src/theme.scss': THEME_SCSS,
    };
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(join(dir, rel, '..'), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    found = Object.values(result.analyzerResults ?? {})
      .flatMap((a) => a.violations ?? [])
      .filter((v) => v.rule === 'raw')
      .map((v) => {
        const m = v.message.match(/property "([^"]+)" has raw value "([^"]+)"/);
        return `${v.file.split('/').pop()}:${v.line} ${m?.[1]} ${m?.[2]}`;
      })
      .sort();
  }, 180_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('a markup <style> block reads every declaration around its comments, and none inside them', () => {
    expect(found.filter((f) => f.startsWith('Card.vue'))).toEqual([
      'Card.vue:12 padding-bottom 8px',
      'Card.vue:12 padding-left 8px',
      'Card.vue:12 padding-right 8px',
      'Card.vue:12 padding-top 8px',
      'Card.vue:15 color #020202',
      'Card.vue:18 color #030303',
      'Card.vue:19 display grid',
      'Card.vue:22 color #040404',
      'Card.vue:23 display block',
      'Card.vue:26 color #050505',
      'Card.vue:30 display inline',
      'Card.vue:33 color #060606',
      'Card.vue:35 display table',
    ]);
  });

  it('an SCSS file names each declaration\'s own line after a multi-line comment', () => {
    expect(found.filter((f) => f.startsWith('theme.scss'))).toEqual([
      'theme.scss:6 color #0b0b0b',
      'theme.scss:7 display flex',
    ]);
  });

  it('a CSS-in-JS template drops its comments, expands its shorthand, and stops at an unclosed comment', () => {
    expect(found.filter((f) => f.startsWith('Panel.ts'))).toEqual([
      'Panel.ts:13 color #0c0c0c',
      'Panel.ts:6 color #0a0a0a',
      'Panel.ts:8 padding-bottom 4px',
      'Panel.ts:8 padding-left 4px',
      'Panel.ts:8 padding-right 4px',
      'Panel.ts:8 padding-top 4px',
    ]);
  });
});
