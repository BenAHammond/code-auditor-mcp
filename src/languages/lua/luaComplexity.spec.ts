/**
 * Lua complexity and size readings: luacheck's cyclomatic complexity, anonymous
 * functions as readable functions, and the Lua `file-symbols` the
 * `solid/method-complexity` and `function-length` rules threshold.
 *
 * Every expected complexity below is luacheck 1.2.0's own number for the same
 * source (`luacheck --no-config --max-cyclomatic-complexity 0 --only 561`),
 * recorded beside the snippet.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { initializeLanguages, initParsers } from '../index.js';
import { TreeSitterLuaAdapter } from './LuaAdapter.js';
import { collectLuaFunctions, LUA_ANONYMOUS } from './luaSyntax.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { parseOne } from '../../phase/runner.js';
import { runPhaseModelOverFiles } from '../../phase/phaseModel.js';
import { fileProducerFor } from '../../phase/producers.js';
import { oracleShortfall } from '../../phase/oracles.js';
import { luaFunctionIndexFacts } from '../../pipelineAdapters.js';
import { extractFunctionsFromSource } from '../../functionScanner.js';
import type { ThresholdValues } from '../../phase/types.js';
import type { AST } from '../types.js';

const FIXTURES = path.resolve(__dirname, '../../../test-fixtures/lua');
const adapter = new TreeSitterLuaAdapter();

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

async function functionsOf(src: string, anonymous = true) {
  const ast: AST = await adapter.parse('s.lua', src);
  try {
    return collectLuaFunctions(getRawNode(ast.root), { anonymous }).map((f) => ({
      name: f.name, line: f.location.start.line, column: f.location.start.column, complexity: f.complexity,
    }));
  } finally {
    ast.dispose?.();
  }
}

// luacheck: lhs 2, doBlock 2, loops 8, inner anonymous 3 (16:12), callback 3 (18:10).
const SNIPPET = `local t = {}
local function lhs(a, b)
    t[a and "x" or "y"] = b or 0
end
local function doBlock(a)
    do
        if a then a = 1 end
        for i = 1, 3 do a = a + i end
    end
    return a and 1
end
local function loops(n)
    while n > 0 and n < 10 do n = n - 1 end
    repeat n = n + 1 until n > 5 or n < 0
    for k, v in pairs(t) do if k then elseif v then else end end
    return function(x) return x and x or n end
end
register(function(e)
    if e then return e.a or e.b end
end)
`;

describe('Complexity matches luacheck — the counting rules', () => {
  it('counts if/elseif/while/repeat/for and each and/or, as luacheck does', async () => {
    const fns = await functionsOf(SNIPPET);
    expect(fns.find((f) => f.name === 'loops')!.complexity).toBe(8);
  });

  it('an and/or in an assignment target is not counted (luacheck reads the right-hand side only)', async () => {
    const fns = await functionsOf(SNIPPET);
    expect(fns.find((f) => f.name === 'lhs')!.complexity).toBe(2);
  });

  it('an if/loop inside `do … end` is not counted; an and/or after it still is', async () => {
    const fns = await functionsOf(SNIPPET);
    expect(fns.find((f) => f.name === 'doBlock')!.complexity).toBe(2);
  });

  it('a nested function is its own reading, not part of its parent', async () => {
    const fns = await functionsOf(SNIPPET);
    const anon = fns.filter((f) => f.name === LUA_ANONYMOUS);
    expect(anon).toEqual([
      { name: LUA_ANONYMOUS, line: 16, column: 12, complexity: 3 },
      { name: LUA_ANONYMOUS, line: 18, column: 10, complexity: 3 },
    ]);
  });

  it('anonymous functions are returned only on request, after the named ones they sit in', async () => {
    expect((await functionsOf(SNIPPET, false)).map((f) => f.name)).toEqual(['lhs', 'doBlock', 'loops']);
    expect((await functionsOf(SNIPPET)).map((f) => f.name)).toEqual(['lhs', 'doBlock', 'loops', LUA_ANONYMOUS, LUA_ANONYMOUS]);
  });

  it('the index rows and the index-sync scanner both carry the anonymous functions', async () => {
    const ast = await adapter.parse('s.lua', SNIPPET);
    const rows = luaFunctionIndexFacts(ast, 's.lua', SNIPPET).filter((r) => r.data.name !== undefined);
    ast.dispose?.();
    expect(rows.map((r) => [r.data.name, r.data.line_number, r.data.complexity])).toEqual([
      ['lhs', 2, 2], ['doBlock', 5, 2], ['loops', 12, 8], [LUA_ANONYMOUS, 16, 3], [LUA_ANONYMOUS, 18, 3],
    ]);
    const scanned = extractFunctionsFromSource(SNIPPET, 's.lua');
    expect(scanned.map((f) => [f.name, f.startLine, f.complexity])).toEqual([
      ['lhs', 2, 2], ['doBlock', 5, 2], ['loops', 12, 8], [LUA_ANONYMOUS, 16, 3], [LUA_ANONYMOUS, 18, 3],
    ]);
  });
});

describe('Lua function symbols (file-symbols) and the rules that read them', () => {
  const file = (rel: string) => {
    const p = path.join(FIXTURES, rel);
    return { path: p, content: readFileSync(p, 'utf8') };
  };

  it('the producer emits one reading per function the chunk defines — the oracle is met exactly', async () => {
    const parsed = (await parseOne(file('complexity/Logic/Wire.lua')))!;
    expect(parsed.format).toBe('lua');
    const producer = fileProducerFor('file-symbols', 'lua')!;
    const facts = producer.process(parsed);
    const deserialize = facts.find((f) => f.name === 'Wire.deserialize')!;
    expect(deserialize).toMatchObject({ line: 51, column: 1, complexity: 17 });
    expect(deserialize.lineCount).toBeGreaterThan(1);
    expect(oracleShortfall(producer.oracle, parsed, facts, producer.id)).toBeNull();
    if (producer.oracle.status === 'counted') expect(producer.oracle.count(parsed)).toBe(facts.length);
    parsed.ast?.dispose?.();
  });

  it('solid/method-complexity and function-length name the Lua function and its value; a short file is clean', async () => {
    const files = [file('complexity/Logic/Wire.lua'), file('complexity/Store.lua'), file('short/Short.lua')];
    const thresholds: ThresholdValues = { maxMethodComplexity: 10, maxLinesPerMethod: 15 };
    const result = await runPhaseModelOverFiles(
      files,
      new Map([['solid/method-complexity', thresholds], ['function-length', thresholds]]),
      { projectRoot: FIXTURES, enabledRules: new Set(['solid/method-complexity', 'function-length']) },
    );
    const readings = result.findings.map((f) => `${f.ruleId} ${path.relative(FIXTURES, f.file)}:${f.line} ${f.message.split('.')[0]}`);
    expect(readings).toContain('solid/method-complexity complexity/Logic/Wire.lua:51 Function "Wire');
    const messages = result.findings.map((f) => f.message);
    expect(messages).toContain('Function "Wire.deserialize" has cyclomatic complexity 17, exceeding the maximum of 10. Consider breaking it into smaller functions.');
    expect(messages).toContain('Function "<anonymous>" has cyclomatic complexity 13, exceeding the maximum of 10. Consider breaking it into smaller functions.');
    expect(result.findings.find((f) => f.message.startsWith('Function "<anonymous>"'))!.symbol).toBe('anonymous@188:11');
    expect(messages).toContain('Function "Wire.deserialize" has 16 lines, exceeding the maximum of 15. Consider breaking it down.');
    expect(result.findings.filter((f) => f.file.endsWith('Short.lua'))).toEqual([]);
  });

  it('functions under the limits produce no reading', async () => {
    const result = await runPhaseModelOverFiles(
      [file('complexity/Logic/Wire.lua')],
      new Map([['solid/method-complexity', { maxMethodComplexity: 17 }], ['function-length', { maxLinesPerMethod: 200 }]]),
      { projectRoot: FIXTURES, enabledRules: new Set(['solid/method-complexity', 'function-length']) },
    );
    expect(result.findings).toEqual([]);
  });

  it('a busted spec file that reaches the rule is measured — configuration alone decides tests', async () => {
    // No rule-level busted predicate: `*_spec.lua` is kept out by the default
    // `excludePaths` glob at discovery. A spec file handed to the rule (a
    // project whose `excludePaths` omits that glob) reads like any Lua file.
    const wire = file('complexity/Logic/Wire.lua');
    const spec = { path: path.join(FIXTURES, 'complexity/spec/wire_spec.lua'), content: wire.content };
    const result = await runPhaseModelOverFiles(
      [spec],
      new Map([['solid/method-complexity', { maxMethodComplexity: 10 }]]),
      { projectRoot: FIXTURES, enabledRules: new Set(['solid/method-complexity']) },
    );
    expect(result.findings.map((f) => path.relative(FIXTURES, f.file))).toContain('complexity/spec/wire_spec.lua');
  });
});
