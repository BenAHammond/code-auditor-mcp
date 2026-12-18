/**
 * `dry/duplicate` and `dry/structural-similarity` compare blocks across files,
 * not only within one: a helper copied into a sibling module is reported
 * against the original in the other file. The per-file findings are unchanged.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runDrySlice } from '../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** A 16-line function body; `name` and the messages vary, the code does not. */
function tsHelper(name: string): string {
  return `
export function ${name}(items: Item[], limit: number): Summary {
  const seen = new Set<string>();
  const out: Item[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    if (item.score < 0) continue;
    out.push(item);
    if (out.length >= limit) break;
  }
  const total = out.reduce((sum, item) => sum + item.score, 0);
  const best = out.reduce((top, item) => (item.score > top.score ? item : top), out[0]);
  const average = out.length === 0 ? 0 : total / out.length;
  const labels = out.map((item) => item.label.trim());
  return { total, best, average, labels };
}
`;
}

/** A Go function with the same statement structure under different names and messages. */
function goHandler(name: string, field: string, msg: string): string {
  return `package app

func ${name}(store Store, id string, input Input) (Result, error) {
	record, err := store.Load(id)
	if err != nil {
		return Result{}, fmt.Errorf("${msg} load: %w", err)
	}
	if record.Locked {
		return Result{}, errors.New("${msg} locked")
	}
	record.${field} = input.${field}
	record.UpdatedAt = time.Now()
	if err := validate(record); err != nil {
		return Result{}, fmt.Errorf("${msg} validate: %w", err)
	}
	if err := store.Save(record); err != nil {
		return Result{}, fmt.Errorf("${msg} save: %w", err)
	}
	return Result{ID: record.ID, Version: record.Version + 1}, nil
}
`;
}

describe('duplication rules compare across files', () => {
  it('reports a verbatim copy in another file against the first occurrence', async () => {
    const findings = await runDrySlice([
      { path: 'src/a.ts', content: tsHelper('summarize') },
      { path: 'src/b.ts', content: tsHelper('summarize') },
    ]);
    const dup = findings.filter((f) => f.ruleId === 'dry/duplicate');
    expect(dup).toHaveLength(1);
    expect(dup[0].file).toBe('src/b.ts');
    expect(dup[0].message).toMatch(/First occurrence at src\/a\.ts:\d+/);
    expect(findings.filter((f) => f.ruleId === 'dry/structural-similarity')).toEqual([]);
  });

  it('reports a block copied verbatim from an earlier file once, as a duplicate, even when a third file is similar', async () => {
    const findings = await runDrySlice([
      { path: 'src/a.ts', content: tsHelper('summarize') },
      { path: 'src/b.ts', content: tsHelper('summarizeItems') },
      { path: 'src/c.ts', content: tsHelper('summarize') },
    ]);
    const atC = findings.filter((f) => f.file === 'src/c.ts');
    expect(atC.map((f) => f.ruleId)).toEqual(['dry/duplicate']);
  });

  it('reports a copy with renamed identifiers as a structural clone', async () => {
    const findings = await runDrySlice([
      { path: 'src/a.ts', content: tsHelper('summarize') },
      { path: 'src/b.ts', content: tsHelper('summarizeItems') },
    ]);
    const similar = findings.filter((f) => f.ruleId === 'dry/structural-similarity');
    expect(similar).toHaveLength(1);
    expect(similar[0].file).toBe('src/b.ts');
    expect(similar[0].message).toMatch(/First occurrence at src\/a\.ts:\d+/);
  });

  it('reports a Go structural clone in b.go against the original in a.go', async () => {
    const findings = await runDrySlice([
      { path: 'a.go', content: goHandler('RenameAccount', 'Name', 'rename') },
      { path: 'b.go', content: goHandler('MoveAccount', 'Region', 'move') },
    ]);
    expect(findings.filter((f) => f.ruleId === 'dry/duplicate')).toEqual([]);
    const similar = findings.filter((f) => f.ruleId === 'dry/structural-similarity');
    expect(similar).toHaveLength(1);
    expect(similar[0].file).toBe('b.go');
    expect(similar[0].message).toMatch(/First occurrence at a\.go:\d+/);
  });

  it('reports nothing for two unrelated functions in different files', async () => {
    const findings = await runDrySlice([
      { path: 'src/a.ts', content: tsHelper('summarize') },
      { path: 'b.go', content: goHandler('RenameAccount', 'Name', 'rename') },
    ]);
    expect(findings.filter((f) => f.ruleId === 'dry/duplicate' || f.ruleId === 'dry/structural-similarity')).toEqual([]);
  });
});
