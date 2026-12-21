/**
 * Test files are decided by configuration alone (Ben's ruling, 2026-12-08:
 * "if we need to exclude test files, do so via config"). No analyzer, rule, or
 * producer carries its own "is this a test file?" predicate; the top-level
 * `excludePaths` — applied at discovery — is the single decision.
 *
 * One project holds a test-shaped file for every rule-level test exclusion that
 * was removed, each carrying a construct the rule reports:
 *
 *   src/inspect.spec.ts      solid/method-complexity   (solid.ts visibleSymbols)
 *   src/sweep.test.ts        loop-query                (dataAccess.ts loop-query isTestOrSpecPath)
 *   tests/nuke.ts            unfiltered-query          (dataAccess.ts unfiltered-query isTestOrSpecPath)
 *   src/many.test.ts         too-many-queries          (querySites.ts isTestOrSpecPath)
 *   __tests__/run.ts         command-injection-risk    (securityDefects.ts isTestOrFixtureFile)
 *   test/creds.js            hardcoded-secret          (secrets.ts test-program skip; mocha declared)
 *   test/helper.ts           unreferenced-module       (reachability.ts isTestFile)
 *   pkg/probe_test.go        import-style              (Go producers' isTestFile('go'))
 *   pkg/probe.go             liskov-substitution       (Go producers' Test*-name skip)
 *   spec/wire_spec.lua       solid/method-complexity   (solid.ts busted isTestFile('lua'))
 *
 * - With `excludePaths: []`, every one of them is reported: nothing outside the
 *   configuration decided they were tests. The project is checked out under a
 *   `tests/` directory on purpose — a path segment above the project root must
 *   not matter either.
 * - With no `excludePaths` key, the default globs (`*.spec.*`, `*.test.*`,
 *   `__tests__/`, `*_test.go`, `*_spec.lua`, and the `test/`, `tests/`, `spec/`
 *   directories) prune every test-shaped file at discovery, while `pkg/probe.go`
 *   (ordinary source) is still reported — which also proves the `tests/` segment
 *   above the project root prunes nothing: globs match root-relative paths.
 *
 * Integration suite — runs the CLI in-process (test/hermetic/cli.ts).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess } from '../../../test/hermetic/cli.js';

const APP = path.resolve(__dirname, '../../..');
const WIRE_LUA = readFileSync(path.join(APP, 'test-fixtures/lua/complexity/Logic/Wire.lua'), 'utf8');

async function audit(dir: string): Promise<any> {
  const out = path.join(dir, '.ca-out');
  rmSync(out, { recursive: true, force: true });
  // A non-zero exit (findings) still writes the report; reading it decides.
  await runCliInProcess(['audit', '--path', '.', '--format', 'json', '--output', out], {
    cwd: dir,
    env: { CODE_AUDITOR_DATA_DIR: undefined, XDG_CACHE_HOME: path.join(dir, '.ca-cache'), NO_COLOR: '1', FORCE_COLOR: '0' },
  });
  return JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf8'));
}

function write(dir: string, rel: string, text: string): void {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
}

/** The parts of an audit report the build-output hint test reads. */
interface AuditReportView {
  metadata: {
    diagnostics?: Array<{ kind: string; message: string; file: string }>;
    fileAccounting: { reasons: Record<string, { files: Array<{ filePath: string }> } | undefined> };
  };
}

/** `rule@relative-file` for every finding in the report. */
function readings(report: any, dir: string): string[] {
  return Object.values(report.analyzerResults as Record<string, any>)
    .flatMap((r: any) => r.violations ?? [])
    .map((v: any) => `${v.rule}@${path.relative(dir, v.file)}`);
}

/** A method whose cyclomatic complexity is 11 (ten `if`s + 1). */
const COMPLEX_METHOD = `export class Inspector {
  inspect(v: number): number {
    let n = 0;
${Array.from({ length: 10 }, (_, i) => `    if (v > ${i}) n += ${i};`).join('\n')}
    return n;
  }
}
`;

const LOOP_QUERY = `const db: D1Database = getDb();
export function sweep(ids: string[]) {
  for (const id of ids) {
    db.prepare("SELECT * FROM items WHERE id = ?").bind(id).all();
  }
}
`;

const UNFILTERED = `const db: D1Database = getDb();
export function nuke() {
  return db.exec("UPDATE users SET active = 0");
}
`;

const MANY_QUERIES = `export function many(db: any) {
  db.query("SELECT 1"); db.query("SELECT 2"); db.query("SELECT 3");
  db.query("SELECT 4"); db.query("SELECT 5"); db.query("SELECT 6");
}
`;

const COMMAND_INJECTION = `import { exec } from 'child_process';
export function run(dir: string) {
  exec(\`ls \${dir}\`);
}
`;

const GO_DOT_IMPORT = `package pkg

import . "fmt"

func helper() {
	Println("x")
}
`;

const GO_TEST_NAMED_METHOD = `package pkg

type Runner struct{}

func (r *Runner) TestRun() {
	panic("boom")
}
`;

/** Every reading the test-shaped files must produce once nothing excludes them. */
/** `pruned`: a default excludePaths glob drops it at discovery; `kept`: ordinary source, still reported. */
const EXPECTED = {
  'solid/method-complexity@src/inspect.spec.ts': 'pruned',
  'loop-query@src/sweep.test.ts': 'pruned',
  'unfiltered-query@tests/nuke.ts': 'pruned',
  'too-many-queries@src/many.test.ts': 'pruned',
  'command-injection-risk@__tests__/run.ts': 'pruned',
  'hardcoded-secret@test/creds.js': 'pruned',
  'unreferenced-module@test/helper.ts': 'pruned',
  'import-style@pkg/probe_test.go': 'pruned',
  'liskov-substitution@pkg/probe.go': 'kept',
  'solid/method-complexity@spec/wire_spec.lua': 'pruned',
  // Cypress's default specPattern: e2e under cypress/e2e/, component specs anywhere.
  'command-injection-risk@cypress/e2e/login.cy.ts': 'pruned',
  'command-injection-risk@src/Button.cy.tsx': 'pruned',
} as const;

describe('test files — configuration alone decides (CLI end to end)', () => {
  let base: string;
  let dir: string;

  beforeAll(() => {
    base = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-config-tests-')));
    // The checkout itself sits under `tests/` — a test-shaped segment above the root.
    dir = path.join(base, 'tests', 'proj');
    mkdirSync(dir, { recursive: true });
    write(dir, 'package.json', JSON.stringify({ name: 'proj', type: 'module', scripts: { test: 'mocha --config test/mocha.js' } }) + '\n');
    write(dir, 'go.mod', 'module example.com/proj\n\ngo 1.22\n');
    write(dir, 'src/inspect.spec.ts', COMPLEX_METHOD);
    write(dir, 'src/sweep.test.ts', LOOP_QUERY);
    write(dir, 'tests/nuke.ts', UNFILTERED);
    write(dir, 'src/many.test.ts', MANY_QUERIES);
    write(dir, '__tests__/run.ts', COMMAND_INJECTION);
    write(dir, 'test/creds.js', "export const password = 'S0meVeryHardPassword';\n");
    write(dir, 'test/helper.ts', 'export function helper(): number {\n  return 1;\n}\n');
    write(dir, 'pkg/probe_test.go', GO_DOT_IMPORT);
    write(dir, 'pkg/probe.go', GO_TEST_NAMED_METHOD);
    write(dir, 'spec/wire_spec.lua', WIRE_LUA);
    write(dir, 'cypress/e2e/login.cy.ts', `import { createStore } from '../support/component';\n${COMMAND_INJECTION}`);
    // Cypress's default supportFile: loaded by Cypress, imported only by specs.
    write(dir, 'cypress/support/component.ts', 'export function createStore(): number {\n  return 1;\n}\n');
    write(dir, 'src/Button.cy.tsx', COMMAND_INJECTION);
    // A committed Next.js static export: build output, pruned by the `_next/` default.
    write(dir, 'static/admin/_next/static/chunks/app-3f9a.js', 'self.__x=function(a){return a};\n');
    // Minified, but outside every default exclude: analyzed, and named as likely build output.
    write(dir, 'vendor/lib.min.js', 'var a=function(b){return b*2};'.repeat(400) + '\n');
  });

  afterAll(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const analyzerConfigs = {
    solid: { maxMethodComplexity: 10 },
    schema: { maxQueriesPerFunction: 5 },
  };
  const rationales = {
    'solid.maxMethodComplexity': 'fixture: small methods must fire',
    'schema.maxQueriesPerFunction': 'fixture: six queries must fire',
  };

  it('with excludePaths: [], every test-shaped file is analyzed and its reading reported', async () => {
    write(dir, '.codeauditor.json', JSON.stringify({ excludePaths: [], analyzerConfigs, rationales }) + '\n');
    const got = readings(await audit(dir), dir);
    for (const key of Object.keys(EXPECTED)) expect(got, key).toContain(key);
  }, 180_000);

  it('with the default excludePaths, test-shaped files are pruned at discovery; ordinary source is reported', async () => {
    write(dir, '.codeauditor.json', JSON.stringify({ analyzerConfigs, rationales }) + '\n');
    const report = await audit(dir);
    const got = readings(report, dir);
    for (const [key, kind] of Object.entries(EXPECTED)) {
      if (kind === 'kept') expect(got, key).toContain(key);
      else expect(got, key).not.toContain(key);
    }
    // The specs that import it are excluded; Cypress loads it, so it is an entry point.
    expect(got).not.toContain('unreferenced-module@cypress/support/component.ts');
    const pruned = (report.metadata.fileAccounting.reasons['directory pruned']?.files ?? [])
      .map((f: any) => path.relative(dir, f.filePath));
    for (const [key, kind] of Object.entries(EXPECTED)) {
      if (kind === 'pruned') expect(pruned).toContain(key.slice(key.indexOf('@') + 1));
    }
    expect(pruned).toContain('static/admin/_next/static/chunks/app-3f9a.js');
    // Only excludePaths excludes: the minified vendor file is analyzed, and the
    // coverage channel names it with a pointer at excludePaths.
    expect(pruned).not.toContain('vendor/lib.min.js');
    const hints = (report.metadata.diagnostics ?? [])
      .filter((d: any) => d.kind === 'likely-build-output')
      .map((d: any) => path.relative(dir, d.file));
    expect(hints).toEqual(['vendor/lib.min.js']);
  }, 180_000);

  it('following the build-output hint excludes the file and keeps every default exclude', async () => {
    write(dir, '.codeauditor.json', JSON.stringify({ analyzerConfigs, rationales }) + '\n');
    const first: AuditReportView = await audit(dir);
    const hint = (first.metadata.diagnostics ?? []).find((d) => d.kind === 'likely-build-output');
    expect(hint?.message).toContain("A project's excludePaths replaces the defaults");
    const match = /set excludePaths in \.codeauditor\.json to (\[.*?\])\./.exec(hint?.message ?? '');
    expect(match, 'the hint names a list to write').not.toBeNull();
    const list = JSON.parse(match?.[1] ?? '[]') as string[];
    expect(list).toContain('vendor/**');
    expect(list).toContain('**/_next/**');

    write(dir, '.codeauditor.json', JSON.stringify({ excludePaths: list, analyzerConfigs, rationales }) + '\n');
    const report: AuditReportView = await audit(dir);
    const pruned = (report.metadata.fileAccounting.reasons['directory pruned']?.files ?? [])
      .map((f) => path.relative(dir, f.filePath));
    expect(pruned).toContain('vendor/lib.min.js');
    for (const [key, kind] of Object.entries(EXPECTED)) {
      if (kind === 'pruned') expect(pruned).toContain(key.slice(key.indexOf('@') + 1));
    }
    expect(pruned).toContain('static/admin/_next/static/chunks/app-3f9a.js');
  }, 180_000);
});
