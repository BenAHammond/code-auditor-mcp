/**
 * Lua duplication readings — `duplicate-string-literal` and `dry/duplicate`
 * read Lua across files, through the same `string-literals` / `code-block`
 * facts the TS producers fill.
 *
 * Fixtures:
 *  - test-fixtures/lua/duplication — Core.lua, Probe.lua, UI/MapPins.lua and
 *    UI/Nameplates.lua copied verbatim from BenAHammond/mobster@017f25b.
 *  - test-fixtures/lua/distinct — two files whose functions share only
 *    keywords and short common expressions.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { initializeLanguages, initParsers } from '../index.js';
import { parseOne, runDrySlice, runSecuritySlice, type InputFile } from '../../phase/runner.js';
import { fileProducerFor } from '../../phase/producers.js';
import { deriveCoverage, presentFormatsOf } from '../../phase/coverage.js';
import { dryRules, seedDryPairs } from '../../phase/rules/dry.js';
import type { CodeBlockFact } from '../../facts/codeBlocks.js';
import type { Finding } from '../../phase/types.js';

const FIXTURES = path.resolve(__dirname, '../../../test-fixtures/lua');

function input(rel: string, as?: string): InputFile {
  return { path: as ?? `/proj/${rel}`, content: readFileSync(path.join(FIXTURES, rel), 'utf8') };
}

const MOBSTER = ['duplication/Core.lua', 'duplication/Probe.lua', 'duplication/UI/MapPins.lua', 'duplication/UI/Nameplates.lua'].map((rel) => input(rel));
const DISTINCT = ['distinct/Bags.lua', 'distinct/Mail.lua'].map((rel) => input(rel));

const of = (findings: Finding[], ruleId: string): Finding[] => findings.filter((f) => f.ruleId === ruleId);

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('Repeated literal — mobster@017f25b UI-GoldIcon in UI/Nameplates.lua and UI/MapPins.lua', () => {
  it('a duplicate-string-literal reading names both occurrences', async () => {
    const findings = of(await runDrySlice(MOBSTER), 'duplicate-string-literal');
    const gold = findings.filter((f) => f.symbol === '"Interface\\\\MoneyFrame\\\\UI-GoldIcon"');
    expect(gold).toHaveLength(1);
    const [f] = gold;
    expect(f.file).toBe('/proj/duplication/UI/MapPins.lua');
    expect(f.line).toBe(9);
    expect(f.message).toContain('/proj/duplication/UI/MapPins.lua:9');
    expect(f.message).toContain('/proj/duplication/UI/Nameplates.lua:6');
    expect(f.resolution?.files).toEqual(['/proj/duplication/UI/MapPins.lua', '/proj/duplication/UI/Nameplates.lua']);
    expect(f.resolution?.lines).toEqual([9, 6]);
  });

  it('groups on the literal content, so a quote-style difference is still the same literal', async () => {
    const a = { path: '/p/A.lua', content: 'local X = "Interface\\\\Icons\\\\Coin"\n' };
    const b = { path: '/p/B.lua', content: "local Y = 'Interface\\\\Icons\\\\Coin'\n" };
    const findings = of(await runDrySlice([a, b]), 'duplicate-string-literal');
    expect(findings).toHaveLength(1);
    expect(findings[0].resolution?.files).toEqual(['/p/A.lua', '/p/B.lua']);
  });

  it('a literal repeated inside busted spec files that reach the rule is a reading (configuration alone decides tests)', async () => {
    // The rule has no busted-test predicate: `*_spec.lua` is kept out by the
    // default `excludePaths` glob before discovery, so a spec file that is
    // handed to the rule is ordinary Lua.
    const lit = 'local name = "Kobold Vermin"\n';
    const findings = await runDrySlice([
      { path: '/p/spec/entries_spec.lua', content: lit },
      { path: '/p/spec/wire_spec.lua', content: lit },
    ]);
    expect(of(findings, 'duplicate-string-literal')).toHaveLength(1);
  });
});

describe('Repeated block — mobster@017f25b isSecret in Probe.lua and Core.lua', () => {
  it('a dry/duplicate reading names both locations', async () => {
    const findings = of(await runDrySlice(MOBSTER), 'dry/duplicate');
    const secret = findings.filter((f) => f.message.includes('isSecret'));
    expect(secret).toHaveLength(1);
    const [f] = secret;
    // Core.lua sorts first, so Probe.lua's copy is the later occurrence.
    expect(f.file).toBe('/proj/duplication/Probe.lua');
    expect(f.line).toBe(17);
    expect(f.message).toContain('/proj/duplication/Probe.lua:17');
    expect(f.message).toContain('First occurrence at /proj/duplication/Core.lua:79 (ns.util.isSecret)');
    expect(f.resolution?.files).toEqual(['/proj/duplication/Probe.lua', '/proj/duplication/Core.lua']);
    expect(f.resolution?.lines).toEqual([17, 79]);
  });

  it('whitespace and comments do not hide a copy; a nested copy is not reported twice', async () => {
    const loop = (comment: string): string => [
      'local function collect(entries, npcID, list)',
      `    for contributor, byNpc in pairs(entries) do ${comment}`,
      '        local e = byNpc[npcID]',
      '        if e and not blocked(contributor) then list[#list + 1] = e end',
      '    end',
      'end',
    ].join('\n');
    const findings = of(await runDrySlice([
      { path: '/p/A.lua', content: loop('') },
      { path: '/p/B.lua', content: loop('-- every contributor').replace('collect', 'gather').replace(/    /g, '\t') },
    ]), 'dry/duplicate');
    // The functions (same params + body) are one reading; the for/if inside
    // them are nested in it and are not reported again.
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain('gather');
    expect(findings[0].message).toContain('First occurrence at /p/A.lua:1 (collect)');
  });
});

describe('Distinct code clean — two Lua functions sharing only keywords and short common expressions', () => {
  it('no duplication reading names them', async () => {
    const findings = await runDrySlice(DISTINCT);
    expect(findings.filter((f) => f.file.endsWith('.lua'))).toEqual([]);
  });
});

describe('only the rules that declare lua read Lua facts', () => {
  it('the lua producers exist for exactly the two duplication facts', () => {
    expect(fileProducerFor('string-literals', 'lua')).toBeDefined();
    expect(fileProducerFor('code-block', 'lua')).toBeDefined();
  });

  it('renamed copy found: structural-similarity reports two Lua functions that differ only in names and values', async () => {
    const files = [input('undeclared/Shapes.lua')];
    const found = of(await runDrySlice(files), 'dry/structural-similarity');
    // b (line 29) is a copy of a (line 5) with every local and string renamed.
    expect(found.map((f) => [f.line, f.message.match(/First occurrence at \S+:(\d+)/)?.[1]])).toEqual([[29, '5']]);
  });

  it('distinct functions clean: no structural-similarity reading on functions of different shapes', async () => {
    expect(of(await runDrySlice(DISTINCT), 'dry/structural-similarity')).toEqual([]);
  });

  it('repeated table constructor: similar-expression reports a second table with the same keys for the same target', async () => {
    const found = of(await runDrySlice([input('tables/Frames.lua')]), 'dry/similar-expression');
    // makeMailFrame's `opts` (line 9) repeats makeBagFrame's (line 4); `layout`
    // (line 14) is another target and shares only two keys.
    expect(found.map((f) => [f.line, f.message.match(/First occurrence at \S+:(\d+)/)?.[1]])).toEqual([[9, '4']]);
    expect(found[0].message).toContain('5 shared fields: width, height, anchor, strata, movable');
  });

  it('distinct tables clean: no similar-expression reading on the distinct fixture', async () => {
    expect(of(await runDrySlice(DISTINCT), 'dry/similar-expression')).toEqual([]);
  });

  it('hardcoded-connection never fires on Lua', async () => {
    const files = [input('undeclared/Shapes.lua')];
    // The Lua literal does reach the shared fact — the rule declares Lua
    // unsupported, so the phase's per-format scoping keeps it from the rule.
    const parsed = await parseOne(files[0]);
    const literals = fileProducerFor('string-literals', 'lua')!.process(parsed!) as Array<{ value: string }>;
    expect(literals.some((l) => l.value.startsWith('"postgres:'))).toBe(true);
    expect(await runSecuritySlice(files)).toEqual([]);
  });

  it('clone-pair history: a Lua renamed copy is seeded as a structural pair, for diverging-clone to track', async () => {
    const parsed = (await parseOne(input('undeclared/Shapes.lua')))!;
    const facts = fileProducerFor('code-block', 'lua')!.process(parsed) as CodeBlockFact[];
    const pairs = seedDryPairs(facts, {} as Parameters<typeof seedDryPairs>[1]);
    expect(pairs.map((p) => [p.rule, p.line1, p.line2])).toEqual([['dry/structural-similarity', 5, 29]]);
  });

  it('coverage: on a Lua-only tree the five Lua-reading rules are clean, and duplicate-import says Lua is not covered yet', () => {
    const coverage = deriveCoverage({ rules: dryRules, findings: [], presentFormats: presentFormatsOf(['/p/A.lua']) });
    const state = Object.fromEntries(coverage.map((c) => [c.ruleId, c.state]));
    expect(state['duplicate-string-literal']).toBe('clean');
    expect(state['dry/duplicate']).toBe('clean');
    expect(state['dry/structural-similarity']).toBe('clean');
    expect(state['dry/similar-expression']).toBe('clean');
    expect(state['dry/diverging-clone']).toBe('clean');
    expect(state['duplicate-import']).toBe('unsupported');
  });
});
