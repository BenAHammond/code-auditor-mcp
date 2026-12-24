/**
 * The Spec-19 oracle items, end to end: each fixture under
 * src/__tests__/fixtures/spec-19/item-*.ts(x) is a standalone shape from a
 * triage of real findings, and the audit must reach the recorded verdict on it
 * (silent on the false positives, firing at the recorded severity on the true
 * ones). The items are audited together as one project through the CLI, with
 * the oracle's thresholds set in .codeauditor.json.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { cpSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { auditJson } from '../../../test/hermetic/cliAudit.js';

const FIXTURES = path.resolve(__dirname, '../fixtures/spec-19');

/** The oracle's thresholds: low enough that the complexity and class-size paths fire deterministically. */
const CONFIG = {
  analyzerConfigs: {
    solid: {
      maxMethodComplexity: 10,
      maxLinesPerMethod: 200,
      maxParametersPerMethod: 20,
      classMethodsThreshold: 5,
      classAggregateComplexity: 30,
    },
    dry: { minLineThreshold: 10 },
  },
  rationales: {
    'solid.maxMethodComplexity': 'oracle: genuinely complex functions must fire',
    'solid.maxLinesPerMethod': 'oracle: complexity, not length, is the method signal',
    'solid.maxParametersPerMethod': 'oracle: parameter count is not under test',
    'solid.classMethodsThreshold': 'oracle: the large service class must fire',
    'solid.classAggregateComplexity': 'oracle: the large service class must fire',
    'dry.minLineThreshold': 'oracle: the ~11-line API router methods qualify',
  },
};

/** One recorded verdict: `rule` in the item file fires `count` times (`'some'` = at least once), at `severity`. */
interface Verdict {
  file: string;
  rule: string;
  count: number | 'some';
  severity?: string;
  why: string;
}

const V = (file: string, rule: string, count: number | 'some', why: string, severity?: string): Verdict => ({
  file, rule, count, severity, why,
});

/** Every oracle item's recorded verdict. */
const VERDICTS: Verdict[] = [
  V('item-11-long-simple-function.ts', 'solid/method-complexity', 0, 'item 11: a long function of complexity 1'),
  V('item-11-long-simple-function.ts', 'solid/single-responsibility', 0, 'item 11: one responsibility'),
  V('item-12-branchless-jsx.tsx', 'solid/method-complexity', 0, 'item 12: a branchless JSX component'),
  V('item-17-data-assembly.ts', 'solid/method-complexity', 0, 'item 17: object-spread assembly, no branches'),
  V('item-11-17-class-methods.ts', 'solid/method-complexity', 0, 'items 11/17 as class methods'),
  V('item-02-hero-repo-shape.ts', 'solid/method-complexity', 0, 'item 2: a query plus .map(), complexity 1'),
  V('item-13-large-switch-handler.ts', 'solid/method-complexity', 'some', 'item 13: a 15+ case switch', 'high'),
  V('item-14-deep-validation.ts', 'solid/method-complexity', 'some', 'item 14: 8 nested conditionals', 'high'),
  V('item-15-complex-query-builder.ts', 'solid/method-complexity', 'some', 'item 15: chained conditionals', 'high'),
  V('item-16-field-mapping-dispatch.ts', 'solid/method-complexity', 'some', 'item 16: 20+ branches', 'high'),
  V('item-18-large-service-class.ts', 'solid/class-size', 'some', 'item 18: an 18-method service class', 'high'),
  V('item-18-large-service-class.ts', 'solid/method-complexity', 'some', 'item 18: its complex methods'),
  V('item-02-llm-loop-no-db.ts', 'loop-query', 0, 'item 2: an LLM call in the loop, the INSERT outside it'),
  V('item-05-findindex-not-db.ts', 'loop-query', 0, 'item 5: Array.findIndex is no query'),
  V('item-06-immemory-iteration.ts', 'loop-query', 0, 'item 6: an in-memory transform'),
  V('item-09-playwright-evaluate.ts', 'sql-injection-risk', 0, 'item 9: page.evaluate with a CSS selector'),
  V('item-10-const-ternary-table.ts', 'sql-injection-risk', 0, 'item 10: a $1-parameterized query'),
  V('item-01-real-loop-insert.ts', 'loop-query', 'some', 'item 1: an INSERT per item', 'severe'),
  V('item-03-real-n-plus-one.ts', 'loop-query', 'some', 'item 3: INSERT RETURNING per item', 'severe'),
  V('item-08-real-nested-n-plus-one.ts', 'loop-query', 'some', 'item 8: per-row child queries', 'severe'),
  V('item-04-real-sql-injection.ts', 'sql-injection-risk', 'some', 'item 4: concatenated input', 'critical'),
  V('item-07-real-template-injection.ts', 'sql-injection-risk', 'some', 'item 7: ${filter} in a template', 'critical'),
  V('item-19-config-duplicate.ts', 'dry/duplicate', 'some', 'item 19: a duplicated config block', 'high'),
  V('item-20-i18n-duplicate.ts', 'dry/duplicate', 'some', 'item 20: a duplicated i18n block', 'high'),
  V('item-21-dup-import.ts', 'duplicate-import', 1, 'item 21: react imported by two statements'),
  V('item-22-dup-import.ts', 'duplicate-import', 1, 'item 22: lodash imported by two statements'),
  V('item-23-dup-import.ts', 'duplicate-import', 0, 'item 23: a value import beside a type-only one'),
  V('item-24-dup-string-css.ts', 'duplicate-string-literal', 0, 'item 24: repeated CSS class strings'),
  V('item-25-dup-string-test.ts', 'duplicate-string-literal', 0, 'item 25: a repeated fixture name'),
  V('item-26-crud-similar.ts', 'dry/structural-similarity', 'some', 'item 26: structurally similar CRUD handlers'),
  V('item-27-api-routers.ts', 'dry/structural-similarity', 'some', 'item 27: structurally similar API routers', 'high'),
];

interface Finding {
  rule: string;
  file: string;
  severity: string;
}

describe('Spec-19 oracle items: each fixture reaches its recorded verdict', () => {
  let findings: Finding[] = [];

  beforeAll(async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-oracle-')));
    const proj = path.join(dir, 'proj');
    for (const name of readdirSync(FIXTURES).filter((n) => n.startsWith('item-'))) {
      cpSync(path.join(FIXTURES, name), path.join(proj, name));
    }
    writeFileSync(path.join(proj, '.codeauditor.json'), JSON.stringify(CONFIG) + '\n');
    const out = path.join(dir, 'out');
    const { exitCode } = await auditJson(proj, out, { CODE_AUDITOR_DATA_DIR: path.join(dir, '.ca-data'), NO_COLOR: '1' });
    expect([0, 2]).toContain(exitCode);
    const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
    findings = Object.values(report.analyzerResults as Record<string, { violations?: Finding[] }>)
      .flatMap((r) => r.violations ?? [])
      .map((v) => ({ rule: v.rule, file: path.basename(v.file), severity: v.severity }));
  }, 180_000);

  it.each(VERDICTS)('$why: $rule in $file', ({ file, rule, count, severity }) => {
    const hits = findings.filter((f) => f.file === file && f.rule === rule);
    // 'some' asks for at least one finding; a number asks for exactly that many.
    expect(count === 'some' ? Math.min(hits.length, 1) : hits.length).toBe(count === 'some' ? 1 : count);
    // Every finding is at the recorded severity (none recorded: any severity).
    expect(hits.filter((h) => severity !== undefined && h.severity !== severity)).toEqual([]);
  });
});
