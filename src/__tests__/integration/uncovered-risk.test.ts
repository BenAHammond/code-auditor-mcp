/**
 * cross-domain/uncovered-risk end to end:
 *  - it is opt-in: with no `coverage` config it does not run, and its coverage
 *    entry says which key enables it;
 *  - with no test file, reach from tests cannot be judged: no finding, and the
 *    entry is `incomplete`, naming the test globs that matched nothing;
 *  - a jest/vitest test body is an anonymous `it` callback, and the calls in it
 *    still reach the code under test.
 *
 * Integration suite — runs the built CLI on a temporary project.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { accessSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const APP = path.resolve(__dirname, '../../..');

/** Run `code-audit audit` on `cwd`, writing JSON to `out`; returns the exit code. */
function audit(cwd: string, out: string): number {
  const dist = path.join(APP, 'dist/cli.js');
  let cmd = process.execPath;
  let argv = [dist];
  try {
    accessSync(dist);
  } catch {
    cmd = 'npx';
    argv = ['tsx', path.join(APP, 'src/cli.ts')];
  }
  try {
    execFileSync(cmd, [...argv, 'audit', '--path', '.', '--format', 'json', '--output', out], {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CODE_AUDITOR_TELEMETRY: '0', XDG_CACHE_HOME: path.join(cwd, '..', 'cache'), CODE_AUDITOR_DATA_DIR: path.join(cwd, '..', 'data') },
    });
    return 0;
  } catch (e) {
    return (e as { status?: number }).status ?? 1;
  }
}

const OPT_IN = JSON.stringify({ analyzerConfigs: { 'cross-domain': { coverage: {} } } });

/** A switch with `n` cases, so the function ranks by complexity. */
function cases(n: number, indent: string): string {
  return Array.from({ length: n }, (_, i) => `${indent}case ${i}: return '${i}';`).join('\n');
}

interface Run {
  entry: { ruleId: string; state: string; reason?: string } | undefined;
  flagged: string[];
}

/** Write `files` into a fresh project, audit it, and read the rule's result. */
function runOn(files: Record<string, string>): Run {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-uncovered-')));
  dirs.push(dir);
  const proj = path.join(dir, 'proj');
  for (const [name, content] of Object.entries(files)) {
    execFileSync('mkdir', ['-p', path.dirname(path.join(proj, name))]);
    writeFileSync(path.join(proj, name), content);
  }
  const out = path.join(dir, 'out');
  expect([0, 2]).toContain(audit(proj, out));
  const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
  const entry = (report.metadata?.coverage ?? []).find((c: { ruleId: string }) => c.ruleId === 'cross-domain/uncovered-risk');
  const flagged = Object.values(report.analyzerResults as Record<string, { violations?: Array<{ rule: string; symbol?: string; message: string }> }>)
    .flatMap((r) => r.violations ?? [])
    .filter((v) => v.rule === 'cross-domain/uncovered-risk')
    .map((v) => v.symbol ?? v.message);
  return { entry, flagged };
}

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
});

const BANDS_GO = `package bands

// Band names a score band.
func Band(n int) string {
\tswitch n {
\tcase 1:
\t\treturn "one"
\tcase 2:
\t\treturn "two"
\t}
\treturn "none"
}
`;

describe('uncovered-risk is opt-in', () => {
  let run: Run;
  beforeAll(() => {
    run = runOn({ 'go.mod': 'module example.com/bands\n\ngo 1.22\n', 'bands.go': BANDS_GO, 'bands_test.go': 'package bands\n' });
  }, 180_000);

  it('does not run without the coverage config, and says which key enables it', () => {
    expect(run.flagged).toEqual([]);
    expect(run.entry?.state).toBe('notApplicable');
    expect(run.entry?.reason).toMatch(/opt-in/);
    expect(run.entry?.reason).toMatch(/coverage/);
  });
});

describe('uncovered-risk with no test file', () => {
  let run: Run;
  beforeAll(() => {
    run = runOn({ '.codeauditor.json': OPT_IN, 'go.mod': 'module example.com/bands\n\ngo 1.22\n', 'bands.go': BANDS_GO });
  }, 180_000);

  it('reports no finding', () => {
    expect(run.flagged).toEqual([]);
  });

  it('marks the rule incomplete, naming the test globs that matched nothing', () => {
    expect(run.entry?.state).toBe('incomplete');
    expect(run.entry?.reason).toMatch(/test-functions/);
    expect(run.entry?.reason).toMatch(/_test\.go/);
  });
});

describe('uncovered-risk with jest-style tests', () => {
  let run: Run;
  beforeAll(() => {
    const trivial = Array.from({ length: 18 }, (_, i) => `export function plain${i}(): number { return ${i}; }`).join('\n');
    run = runOn({
      '.codeauditor.json': OPT_IN,
      'src/price.ts': `export function priceOf(n: number): string {\n  switch (n) {\n${cases(30, '    ')}\n  }\n  return '';\n}\n\nexport function rankOf(n: number): string {\n  switch (n) {\n${cases(30, '    ')}\n  }\n  return '';\n}\n\n${trivial}\n`,
      'src/price.test.ts': `import { priceOf } from './price';\n\ndescribe('price', () => {\n  it('prices', () => {\n    expect(priceOf(2)).toBe('2');\n  });\n});\n`,
    });
  }, 180_000);

  it('a function called only inside an it() callback is reached', () => {
    expect(run.flagged.some((f) => /priceOf/.test(f))).toBe(false);
  });

  it('an equally complex function no test calls is reported', () => {
    expect(run.flagged.some((f) => /rankOf/.test(f))).toBe(true);
  });
});

describe('uncovered-risk with a rendered component', () => {
  let run: Run;
  beforeAll(() => {
    const trivial = Array.from({ length: 18 }, (_, i) => `export function plain${i}(): number { return ${i}; }`).join('\n');
    const component = (name: string) => `export function ${name}({ n }: { n: number }) {\n  switch (n) {\n${cases(30, '    ').replace(/return '(\d+)';/g, "return <b>$1</b>;")}\n  }\n  return null;\n}\n`;
    run = runOn({
      '.codeauditor.json': OPT_IN,
      'src/Price.tsx': `${component('PriceTag')}\n${component('RankTag')}\n${trivial}\n`,
      'src/Price.test.tsx': `import { PriceTag } from './Price';\n\nit('renders', () => {\n  render(<PriceTag n={2} />);\n});\n`,
    });
  }, 180_000);

  it('a component rendered in a test is reached', () => {
    expect(run.flagged.some((f) => /PriceTag/.test(f))).toBe(false);
  });

  it('an equally complex component no test renders is reported', () => {
    expect(run.flagged.some((f) => /RankTag/.test(f))).toBe(true);
  });
});
