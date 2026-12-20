/**
 * A naming rule scoped to an export kind, end to end: the index labels each
 * export with the miner's kind, and the rule judges only that population.
 * Hermetic: in-memory project through the real audit runner.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAuditRunner } from '../auditRunner.js';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';

const dirs: string[] = [];
beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const RULE = {
  id: 'components-pascal', kind: 'naming' as const, severity: 'high' as const,
  path: 'src/components/*', exports: '^[A-Z][a-zA-Z0-9]*$', exportKinds: ['function' as const],
};

/** Audit a fresh project holding `files` with the kind-scoped rule; return its naming findings. */
async function namingFindings(files: Record<string, string>): Promise<Array<{ file: string; line: number; symbol?: string }>> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-kinds-')));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'package.json'), '{"name":"kinds","type":"module"}\n');
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), content);
  }
  const result = await createAuditRunner({ projectRoot: dir, rules: [RULE] }).run();
  const invariants = result.analyzerResults?.invariants;
  expect(invariants, 'the invariants analyzer ran').toBeDefined();
  return (invariants.violations ?? []).filter((v: { rule?: string; ruleId?: string }) => (v.rule ?? v.ruleId) === RULE.id);
}

describe('naming rule scoped to an export kind', () => {
  it('judges only its kind: `const STATUS` beside `function Card()` is no finding', async () => {
    const found = await namingFindings({ 'src/components/a.ts': 'export function Card(): number {\n  return 1;\n}\nexport const STATUS = 1;\nexport const page_size = 20;\n' });
    expect(found).toEqual([]);
  });

  it('still fires on its kind: `function card()` is a finding at its line', async () => {
    const found = await namingFindings({ 'src/components/b.ts': '// helper\nexport function card(): number {\n  return 1;\n}\n' });
    expect(found.map((v) => [path.basename(v.file), v.line])).toEqual([['b.ts', 2]]);
  });
});
