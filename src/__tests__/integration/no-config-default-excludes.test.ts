/**
 * A project with no `.codeauditor.json` gets the default excludePaths.
 *
 * Bug (a-project-with-no-config-file-gets-no-default-excludes): the audit
 * runner loaded config only when a `.codeauditor.json` existed, so a project
 * with no config file ran with `excludePaths` undefined while
 * `code-audit print-config` reported the defaults as in effect. What the tool
 * said it would exclude and what it excluded differed.
 *
 * The fixture uses a default glob WITHOUT brace alternation (`** /build/**`,
 * which reaches a nested `build/` dir that discovery's root-anchored `build`
 * prune does not), so the assertion does not depend on brace-glob matching.
 *
 * Integration suite — loads tree-sitter WASM; run with `pnpm run test:integration`.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, writeFile, mkdir } from 'fs/promises';
import { rmSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

const APP_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

let projectRoot: string;
let dataDir: string;

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  projectRoot = await mkdtemp(join(tmpdir(), 'ca-no-config-'));
  dataDir = await mkdtemp(join(tmpdir(), 'ca-no-config-data-'));
  await mkdir(join(projectRoot, 'src', 'pages', 'site', 'build'), { recursive: true });
  await writeFile(
    join(projectRoot, 'src', 'app.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
  );
  await writeFile(
    join(projectRoot, 'src', 'pages', 'site', 'build', 'route.ts'),
    'export function route(): string {\n  return "built";\n}\n',
  );
});

afterAll(() => {
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe('no config file — the audit applies the defaults print-config reports', () => {
  it('a file matching a default excludePaths glob is not analyzed, and print-config lists that glob', async () => {
    const result = await runAudit({ projectRoot } as any);
    const accounting = result.metadata.fileAccounting!;
    const routeFile = join(projectRoot, 'src', 'pages', 'site', 'build', 'route.ts');
    const appFile = join(projectRoot, 'src', 'app.ts');

    // Non-vacuous: the ordinary source file is analyzed.
    expect(accounting.analyzed).toBe(1);

    // The nested build file is dropped by the default `**/build/**` glob.
    const pruned = accounting.reasons['directory pruned']?.files ?? [];
    const routeEntry = pruned.find((f) => f.filePath === routeFile);
    expect(routeEntry, `route.ts should be pruned; pruned=${JSON.stringify(pruned)}`).toBeDefined();
    const excludingGlob = routeEntry!.rule!;
    expect(excludingGlob).toBe(resolve(projectRoot, '**/build/**'));
    expect(pruned.some((f) => f.filePath === appFile)).toBe(false);

    // print-config — run from a DIFFERENT cwd — reports the glob that excluded it.
    const out = execFileSync(
      process.execPath,
      [join(APP_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(APP_ROOT, 'src', 'cli.ts'),
        'print-config', appFile, '--path', projectRoot, '--json'],
      { cwd: tmpdir(), encoding: 'utf-8', env: { ...process.env, CODE_AUDITOR_DATA_DIR: dataDir } },
    );
    const printed = JSON.parse(out.slice(out.indexOf('{')));
    expect(printed.configPath).toBeNull();
    const excludeKey = printed.topLevel.find((k: { key: string }) => k.key === 'excludePaths');
    expect(excludeKey.source).toBe('default');
    expect(excludeKey.value).toContain(excludingGlob);
  }, 60_000);
});
