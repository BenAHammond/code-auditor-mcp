/**
 * The size and complexity findings say what to do: struct-size names the field
 * groups to split out, function-size states its three numbers, interface-size
 * says to split by caller, and method-complexity says how to break a function up.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../../languages/index.js';
import { runPhaseModelOverFiles } from '../phaseModel.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** The findings of `rule` over one Go file. */
async function goFindings(rule: string, content: string) {
  const { findings } = await runPhaseModelOverFiles([{ path: '/p/cfg/cfg.go', content }], new Map(), { projectRoot: '/p', enabledRules: new Set([rule]) });
  return findings.filter((f) => f.ruleId === rule);
}

describe('struct-size names the field groups to move out', () => {
  it('lists fields sharing a leading or trailing word as structs to split out', async () => {
    const fields = ['DomainName', 'Region', 'VpcCIDR', 'DesiredNodeCount', 'MinNodeCount', 'MaxNodeCount',
      'DbInstance', 'DbRetain', 'DbProtect', 'DbStorage', 'RedisType', 'Prefix', 'Zone', 'Owner', 'Team', 'Tier'];
    const content = `package cfg\n\ntype Stack struct {\n${fields.map((f) => `\t${f} string`).join('\n')}\n}\n\nfunc (s Stack) Name() string { return s.Prefix }\n`;
    const [f] = await goFindings('struct-size', content);
    expect(f.message).toBe('Struct "Stack" has 16 untagged fields, exceeding the maximum of 15.');
    expect(f.resolution?.summary).toContain('Db* (DbInstance, DbRetain, DbProtect, DbStorage); *NodeCount (DesiredNodeCount, MinNodeCount, MaxNodeCount)');
    expect(f.resolution?.summary).toContain('dismiss this finding with that reason');
  });
});

describe('function-size states its numbers', () => {
  it('names the parameter, return and complexity counts and a fix', async () => {
    const ifs = Array.from({ length: 21 }, (_, i) => `\tif a == ${i} {\n\t\treturn 0, "", nil\n\t}`).join('\n');
    const content = `package cfg\n\nfunc Big(a, b, c, d, e, f, g int) (int, string, error) {\n${ifs}\n\treturn 1, "", nil\n}\n`;
    const [f] = await goFindings('function-size', content);
    expect(f.message).toMatch(/^Function "Big" has 7 parameters, 3 return values and cyclomatic complexity \d+; each is over its limit \(6, 2 and 20\)\.$/);
    expect(f.resolution?.summary).toContain('return a result struct instead of 3 values');
  });
});

/** The findings of `rule` over one file at `path`, with a 40-line function limit. */
async function lengthFindings(path: string, content: string) {
  const { findings } = await runPhaseModelOverFiles([{ path, content }], new Map([['function-length', { maxLinesPerMethod: 40 }]]), {
    projectRoot: '/p', enabledRules: new Set(['function-length']),
  });
  return findings.filter((f) => f.ruleId === 'function-length');
}

describe('function-length names where to split', () => {
  it('lists the largest top-level blocks with their lines and what they are (TypeScript)', async () => {
    const cases = Array.from({ length: 12 }, (_, i) => `    case ${i}:\n      out.push(${i});\n      break;`).join('\n');
    const prep = Array.from({ length: 8 }, (_, i) => `  const v${i} = n + ${i};`).join('\n');
    const content = `export function route(n: number): number[] {\n  const out: number[] = [];\n${prep}\n  switch (n) {\n${cases}\n  }\n  for (const x of out) {\n${Array.from({ length: 16 }, (_, i) => `    out.push(x + v${i % 8});`).join('\n')}\n  }\n  return out;\n}\n`;
    const [f] = await lengthFindings('/p/src/route.ts', content);
    expect(f.message).toMatch(/^Function "route" has \d+ lines, exceeding the maximum of 40\. Its largest blocks are lines 11–48 \(a `switch`\) and 49–66 \(a loop\)\.$/);
    expect(f.resolution?.summary).toContain('Move each of those blocks into its own function named for what it does');
    expect(f.resolution?.summary).toContain('dismiss this finding with that reason');
  });

  it('a component whose bulk is its returned JSX is told to split it into child components', async () => {
    const rows = Array.from({ length: 40 }, (_, i) => `      <li key="${i}">item ${i}</li>`).join('\n');
    const content = `export function List() {\n  const title = 'Items';\n  return (\n    <ul title={title}>\n${rows}\n    </ul>\n  );\n}\n`;
    const [f] = await lengthFindings('/p/src/List.tsx', content);
    expect(f.message).toContain('Its largest block is lines 3–');
    expect(f.message).toContain('(the returned JSX)');
    expect(f.resolution?.summary).toContain('split the returned JSX into child components');
  });

  it('reads Go bodies the same way', async () => {
    const arms = Array.from({ length: 14 }, (_, i) => `\tcase ${i}:\n\t\tn += ${i}`).join('\n');
    const content = `package cfg\n\nfunc Route(n int) int {\n${Array.from({ length: 6 }, (_, i) => `\tn += ${i}`).join('\n')}\n\tswitch n {\n${arms}\n\t}\n${Array.from({ length: 6 }, (_, i) => `\tn -= ${i}`).join('\n')}\n\treturn n\n}\n`;
    const [f] = await lengthFindings('/p/cfg/cfg.go', content);
    expect(f.message).toMatch(/Its largest block is lines 10–39 \(a `switch`\)\.$/);
  });

  it('reads Lua bodies the same way, and a `do … end` block is not a loop', async () => {
    const body = (pad: string) => Array.from({ length: 20 }, (_, i) => `${pad}n = n + ${i}`).join('\n');
    const content = `local function route(n)\n  if n > 0 then\n${body('    ')}\n  end\n  do\n${body('    ')}\n  end\n  return n\nend\n`;
    const [f] = await lengthFindings('/p/src/route.lua', content);
    expect(f.message).toMatch(/Its largest blocks are lines 2–23 \(an `if`\) and 24–45 \(do statement\)\.$/);
  });

  it('a long flat function gets the group-by-step advice, not a block list', async () => {
    const content = `export function flat(n: number): number {\n${Array.from({ length: 45 }, (_, i) => `  n += ${i};`).join('\n')}\n  return n;\n}\n`;
    const [f] = await lengthFindings('/p/src/flat.ts', content);
    expect(f.message).toBe('Function "flat" has 48 lines, exceeding the maximum of 40.');
    expect(f.resolution?.summary).toContain('No single block dominates "flat"');
  });
});
