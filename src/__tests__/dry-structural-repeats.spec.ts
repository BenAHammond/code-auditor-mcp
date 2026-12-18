/**
 * `dry/structural-similarity` counts repeated skeleton bigrams: two loops that
 * build different messages field by field (17 fields and 11) are not clones,
 * while two functions with the same statements still are.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runDrySlice } from '../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** A loop mapping each row into a `msg` literal, one field per line. */
function mapper(fn: string, msg: string, fields: string[]): string {
  return `package app

func ${fn}(rows []Row) []*pb.${msg} {
	out := make([]*pb.${msg}, 0, len(rows))
	for _, r := range rows {
		out = append(out, &pb.${msg}{
${fields.map((f) => `\t\t\t${f}: r.${f},`).join('\n')}
		})
	}
	return out
}
`;
}

const names = (prefix: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe('structural similarity counts repeated fields', () => {
  it('does not pair two field-by-field literals of different sizes', async () => {
    const findings = await runDrySlice([
      { path: 'a.go', content: mapper('ToQueueItems', 'QueueItem', names('Field', 17)) },
      { path: 'b.go', content: mapper('ToDocs', 'Doc', names('Attr', 11)) },
    ]);
    expect(findings.filter((f) => f.ruleId === 'dry/structural-similarity')).toEqual([]);
  });

  it('does not pair them within one file either', async () => {
    const findings = await runDrySlice([
      { path: 'a.go', content: mapper('ToQueueItems', 'QueueItem', names('Field', 17)) + mapper('ToDocs', 'Doc', names('Attr', 11)).replace('package app\n', '') },
    ]);
    expect(findings.filter((f) => f.ruleId === 'dry/structural-similarity')).toEqual([]);
  });

  it('still reports two mappers of the same size', async () => {
    const findings = await runDrySlice([
      { path: 'a.go', content: mapper('ToQueueItems', 'QueueItem', names('Field', 14)) },
      { path: 'b.go', content: mapper('ToDocs', 'Doc', names('Attr', 14)) },
    ]);
    const similar = findings.filter((f) => f.ruleId === 'dry/structural-similarity');
    expect(similar).toHaveLength(1);
    expect(similar[0].file).toBe('b.go');
  });

  it('does not pair two methods that only return long, different templates', async () => {
    const page = (cls: string, word: string): string => `export class ${cls} {
  instructions(): string {
    return \`
${Array.from({ length: 18 }, (_, i) => `${word} step ${i + 1}: do the ${word} thing`).join('\n')}
\`;
  }
}
`;
    const findings = await runDrySlice([
      { path: 'src/a.ts', content: page('AlphaGuide', 'alpha') },
      { path: 'src/b.ts', content: page('BetaGuide', 'beta') },
    ]);
    expect(findings.filter((f) => f.ruleId === 'dry/structural-similarity')).toEqual([]);
  });

  it('still pairs two methods whose code sits inside template interpolations', async () => {
    const call = (fn: string, word: string): string => `  ${fn}(params) {
    return \`fn(\${columnize(
      params.column,
      this.builder,
      this.client,
      this.bindings
    )}, ${word} \${this.client.parameter(
      params.path,
      this.builder,
      this.bindings
    )} = \${this.client.parameter(
      params.value,
      this.builder,
      this.bindings
    )})\`;
  }`;
    const findings = await runDrySlice([
      { path: 'src/compiler.ts', content: `export class Compiler {\n${call('jsonSet', 'set')}\n\n${call('jsonInsert', 'insert')}\n}\n` },
    ]);
    expect(findings.filter((f) => f.ruleId === 'dry/structural-similarity' || f.ruleId === 'dry/duplicate')).toHaveLength(1);
  });
});
