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
