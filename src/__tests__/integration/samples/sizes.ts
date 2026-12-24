/**
 * The size findings say what to do, end to end: struct-size names the field
 * groups to split out, function-size states its three numbers, and
 * function-length names the blocks to move out (in TypeScript, TSX, Go and
 * Lua) or, for a flat body, how to group it. They replace sizeFindingFixes.
 */
import type { CaseSample, CaseSamples } from './types.js';

/** `n` lines, each `make(i)`, joined by newlines. */
const lines = (n: number, make: (i: number) => string): string => Array.from({ length: n }, (_, i) => make(i)).join('\n');

const STACK_FIELDS = ['DomainName', 'Region', 'VpcCIDR', 'DesiredNodeCount', 'MinNodeCount', 'MaxNodeCount',
  'DbInstance', 'DbRetain', 'DbProtect', 'DbStorage', 'RedisType', 'Prefix', 'Zone', 'Owner', 'Team', 'Tier'];

/** A function-length case at a 40-line limit, in its own project. */
const longFn = (name: string, path: string, code: string, mentions: string[]): CaseSample =>
  ({ name, path, code, ownProject: true, config: { solid: { maxLinesPerMethod: 40 } }, count: 1, mentions });

const ROUTE_TS = `export function route(n: number): number[] {\n  const out: number[] = [];\n${lines(8, (i) => `  const v${i} = n + ${i};`)}\n  switch (n) {\n`
  + `${lines(12, (i) => `    case ${i}:\n      out.push(${i});\n      break;`)}\n  }\n  for (const x of out) {\n${lines(16, (i) => `    out.push(x + v${i % 8});`)}\n  }\n  return out;\n}\n`;

const LIST_TSX = `export function List() {\n  const title = 'Items';\n  return (\n    <ul title={title}>\n${lines(40, (i) => `      <li key="${i}">item ${i}</li>`)}\n    </ul>\n  );\n}\n`;

const ROUTE_GO = `package cfg\n\nfunc Route(n int) int {\n${lines(6, (i) => `\tn += ${i}`)}\n\tswitch n {\n${lines(14, (i) => `\tcase ${i}:\n\t\tn += ${i}`)}\n\t}\n${lines(6, (i) => `\tn -= ${i}`)}\n\treturn n\n}\n`;

const ROUTE_LUA = `local function route(n)\n  if n > 0 then\n${lines(20, (i) => `    n = n + ${i}`)}\n  end\n  do\n${lines(20, (i) => `    n = n + ${i}`)}\n  end\n  return n\nend\n`;

/** Size cases by rule ID. */
export const SIZE_CASES: CaseSamples = {
  'struct-size': {
    invalid: [
      { name: 'names the field groups sharing a leading or trailing word as structs to split out', path: 'cfg/stack.go',
        code: `package cfg\n\ntype Stack struct {\n${STACK_FIELDS.map((f) => `\t${f} string`).join('\n')}\n}\n\nfunc (s Stack) Name() string { return s.Prefix }\n`,
        count: 1,
        mentions: ['Struct "Stack" has 16 untagged fields, exceeding the maximum of 15.',
          'Db* (DbInstance, DbRetain, DbProtect, DbStorage); *NodeCount (DesiredNodeCount, MinNodeCount, MaxNodeCount)', 'dismiss this finding with that reason'] },
    ],
  },
  'function-size': {
    invalid: [
      { name: 'names the parameter, return and complexity counts, and a fix', path: 'cfg/big.go',
        code: `package cfg\n\nfunc Big(a, b, c, d, e, f, g int) (int, string, error) {\n${lines(21, (i) => `\tif a == ${i} {\n\t\treturn 0, "", nil\n\t}`)}\n\treturn 1, "", nil\n}\n`,
        count: 1,
        mentions: ['Function "Big" has 7 parameters, 3 return values and cyclomatic complexity', 'each is over its limit (6, 2 and 20).', 'return a result struct instead of 3 values'] },
    ],
  },
  'function-length': {
    invalid: [
      longFn('names the largest top-level blocks with their lines and what they are', 'route.ts', ROUTE_TS,
        ['Its largest blocks are lines 11–48 (a `switch`) and 49–66 (a loop).', 'Move each of those blocks into its own function named for what it does', 'dismiss this finding with that reason']),
      longFn('a component whose bulk is its returned JSX is told to split it into child components', 'List.tsx', LIST_TSX,
        ['Its largest block is lines 3–', '(the returned JSX)', 'split the returned JSX into child components']),
      longFn('reads Go bodies the same way', 'cfg/route.go', ROUTE_GO, ['Its largest block is lines 10–39 (a `switch`).']),
      longFn('reads Lua bodies the same way; a do … end block is not a loop', 'route.lua', ROUTE_LUA,
        ['Its largest blocks are lines 2–23 (an `if`) and 24–45 (do statement).']),
      longFn('a long flat function gets the group-by-step advice, not a block list', 'flat.ts',
        `export function flat(n: number): number {\n${lines(45, (i) => `  n += ${i};`)}\n  return n;\n}\n`,
        ['Function "flat" has 48 lines, exceeding the maximum of 40.', 'No single block dominates "flat"']),
    ],
  },
};
