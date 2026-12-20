/**
 * `conventions propose` emits rules the engine runs as written: a pasted
 * naming proposal reports a later export that breaks it, every path is
 * project-relative, and a form convention is never written as a ban.
 *
 * Hermetic: the CLI runs in-process on an in-memory project.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess } from '../../test/hermetic/cli.js';
import { validateRulesConfig } from '../invariants/ruleValidator.js';
import { escapeGlob, keepRulesThatHold, proposeRules } from './proposeRules.js';
import { createAuditRunner } from '../auditRunner.js';

const env = { CODE_AUDITOR_TELEMETRY: '0' };
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Write files (relative path → content) into a fresh project with a package.json. */
function project(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-propose-')));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'package.json'), '{"name":"propose-fixture","type":"module"}\n');
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

/** `count` PascalCase exported functions spread over files in `dir`. */
function pascalExports(dir: string, count: number): Record<string, string> {
  const files: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    const file = `${dir}/Part${Math.floor(i / 6)}.ts`;
    files[file] = (files[file] ?? '') + `export function Widget${i}(): number {\n  return ${i};\n}\n`;
  }
  return files;
}

/** Sync the index and return the parsed `conventions propose --json` output. */
async function propose(dir: string): Promise<Array<Record<string, unknown>>> {
  const sync = await runCliInProcess(['index', 'sync'], { cwd: dir, env });
  expect(sync.exitCode, sync.stderr).toBe(0);
  const result = await runCliInProcess(['conventions', 'propose', '--json'], { cwd: dir, env });
  expect(result.exitCode, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

describe('conventions propose', () => {
  it('naming proposal fires: a pasted proposal reports a later lowercase export', async () => {
    const dir = project(pascalExports('src/common', 24));
    const rules = await propose(dir);
    const rule = rules.find((r) => r.path === 'src/common/*');
    expect(rule, JSON.stringify(rules)).toMatchObject({ kind: 'naming', severity: 'high', exports: '^[A-Z][a-zA-Z0-9]*$' });
    expect(validateRulesConfig({ rules })).toEqual([]);

    writeFileSync(path.join(dir, '.codeauditor.json'), JSON.stringify({ rules }, null, 2));
    writeFileSync(path.join(dir, 'src/common/late.ts'), 'export function lowerName(): number {\n  return 1;\n}\n');
    const changed = await runCliInProcess(['changed', '--json', 'src/common/late.ts'], { cwd: dir, env });
    expect(changed.exitCode, changed.stderr).toBe(2);
    expect(changed.stdout).toContain(String(rule?.id ?? "missing rule"));
    expect(changed.stdout).toContain('lowerName');
  }, 90_000);

  it('paths are project-relative, with glob metacharacters escaped', async () => {
    const dir = project(pascalExports('app/[locale]/parts', 24));
    const rules = await propose(dir);
    expect(rules.length).toBeGreaterThan(0);
    for (const r of rules) {
      for (const v of Object.values(r)) expect(String(v).startsWith(dir), `${r.id}: ${v}`).toBe(false);
      expect(path.isAbsolute(String(r.path))).toBe(false);
    }
    expect(rules.map((r) => r.path)).toContain('app/\\[locale\\]/parts/*');

    // The escaped glob still matches its directory once pasted.
    writeFileSync(path.join(dir, '.codeauditor.json'), JSON.stringify({ rules }, null, 2));
    writeFileSync(path.join(dir, 'app/[locale]/parts/late.ts'), 'export function lowerName(): number {\n  return 1;\n}\n');
    const changed = await runCliInProcess(['changed', '--json', 'app/[locale]/parts/late.ts'], { cwd: dir, env });
    expect(changed.exitCode, changed.stderr).toBe(2);
    expect(changed.stdout).toContain('lowerName');
  }, 90_000);

  it('scopes a proposal to the export kind it was mined over, so a constant beside the functions does not break it', async () => {
    // 24 PascalCase functions make a function convention; the miner never
    // counts constants, and a function-scoped rule does not judge them.
    const dir = project({
      ...pascalExports('src/common', 24),
      'src/common/cols.ts': 'export const COLUMNS = [1];\nexport const PAGE_SIZE = 20;\nexport const MAX_ROWS = 50;\n',
    });
    const rules = await propose(dir);
    const rule = rules.find((r) => r.path === 'src/common/*');
    expect(rule, JSON.stringify(rules)).toBeDefined();
    expect(rule.exportKinds).toEqual(['function']);
    expect(rule.message).toMatch(/^Exported functions in src\/common\/ use PascalCase/);
    // The engine is the judge: the proposed rule reports nothing today.
    const check = await createAuditRunner({ projectRoot: dir, rules: [rule] }).run();
    expect(check.analyzerResults?.invariants?.violations ?? []).toEqual([]);
  }, 90_000);

  it('no ban for a form convention', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 25; i++) files[`src/feature/f${i}.ts`] = `import path from 'node:path';\nexport function sep${i}(): string {\n  return path.sep;\n}\n`;
    const dir = project(files);
    const rules = await propose(dir);
    // The miner did find the form convention; propose declines to ban it.
    const listed = await runCliInProcess(['conventions', 'list', '--json'], { cwd: dir, env });
    const mined = JSON.parse(listed.stdout) as Array<{ domain: string; antecedent?: string }>;
    expect(mined.some((c) => c.domain === 'import-form' && c.antecedent === 'node:path'), listed.stdout.slice(0, 400)).toBe(true);
    expect(rules.filter((r) => r.kind === 'import-ban')).toEqual([]);
    expect(rules.every((r) => r.kind === 'naming')).toBe(true);
  }, 90_000);
});

describe('proposeRules', () => {
  const root = '/repo';
  const naming = { domain: 'naming', pattern: 'PascalCase', support: 30, total_cases: 30, confidence: 1 };

  it('proposes only conventions with no exception and enough support', () => {
    const { rules, skipped } = proposeRules([
      { ...naming, directory: '/repo/src/a' },
      { ...naming, directory: '/repo/src/b', confidence: 0.95 },
      { ...naming, directory: '/repo/src/c', support: 19 },
      { domain: 'import-form', directory: '/repo/src/d', support: 40, confidence: 1 },
      { ...naming, directory: '/elsewhere/src' },
    ], root);
    expect(rules.map((r) => r.path)).toEqual(['src/a/*']);
    expect(skipped).toEqual({ notMappable: 1, notUniversal: 2, outsideProject: 1 });
  });

  it('gives every rule a unique id that passes validation', () => {
    const { rules } = proposeRules([
      { ...naming, directory: '/repo/src/a-b' },
      { ...naming, directory: '/repo/src/a_b' },
      { ...naming, directory: '/repo' },
    ], root);
    expect(new Set(rules.map((r) => r.id)).size).toBe(3);
    expect(rules.find((r) => r.path === '*')?.id).toBe('naming-root');
    expect(validateRulesConfig({ rules })).toEqual([]);
  });

  it('keeps only the candidates with no finding', () => {
    const { rules } = proposeRules([
      { ...naming, directory: '/repo/src/a' },
      { ...naming, directory: '/repo/src/b' },
    ], root);
    const { held, dropped } = keepRulesThatHold(rules, [
      { rule: 'naming-src-b', file: 'src/b/x.ts', line: 3 },
      { rule: 'naming-src-b', file: 'src/b/y.ts', line: 1 },
      { rule: 'some-other-rule', file: 'src/a/z.ts', line: 1 },
    ]);
    expect(held.map((r) => r.id)).toEqual(['naming-src-a']);
    expect(dropped).toEqual([{ rule: rules[1], findings: 2, example: 'src/b/x.ts:3' }]);
  });

  it('escapes picomatch metacharacters', () => {
    expect(escapeGlob('app/[locale]/(group)/{x}')).toBe('app/\\[locale\\]/\\(group\\)/\\{x\\}');
  });
});
