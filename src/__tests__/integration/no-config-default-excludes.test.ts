/**
 * A project with no `.codeauditor.json` gets the default excludePaths.
 *
 * Bug (a-project-with-no-config-file-gets-no-default-excludes): the audit
 * runner loaded config only when a `.codeauditor.json` existed, so a project
 * with no config file ran with `excludePaths` undefined while
 * `code-audit print-config` reported the defaults as in effect. What the tool
 * said it would exclude and what it excluded differed.
 *
 * The defaults must also not reverse Spec 45: `build` is root-anchored in
 * discovery because a nested `src/pages/…/build/…` dir is a real file-router
 * route. The default glob is therefore the root-anchored `build/` glob, not
 * the any-depth one — a nested build route is analyzed, root `build/` is not.
 *
 * The glob-excluded fixture is a test file (the default `*.test.{ts,…}`
 * glob), which only a default excludePaths glob — never discovery's dir prune —
 * removes.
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
  await mkdir(join(projectRoot, 'src', 'pages', 'x', 'build'), { recursive: true });
  await mkdir(join(projectRoot, 'build'), { recursive: true });
  await writeFile(
    join(projectRoot, 'src', 'app.ts'),
    'export function add(a: number, b: number): number {\n  return a + b;\n}\n',
  );
  await writeFile(
    join(projectRoot, 'src', 'app.test.ts'),
    'export function addCase(): number {\n  return 3;\n}\n',
  );
  await writeFile(
    join(projectRoot, 'src', 'types.test-d.ts'),
    'function main(): void {}\n',
  );
  await writeFile(
    join(projectRoot, 'src', 'pages', 'x', 'build', 'page.ts'),
    'export function page(): string {\n  return "route";\n}\n',
  );
  await writeFile(
    join(projectRoot, 'build', 'out.js'),
    'export function out() {\n  return "built";\n}\n',
  );
});

afterAll(() => {
  rmSync(projectRoot, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe('no config file — the audit applies the defaults print-config reports', () => {
  it('a nested src/pages/x/build route is analyzed; root build/ and a default-glob test file are not', async () => {
    const result = await runAudit({ projectRoot } as any);
    const accounting = result.metadata.fileAccounting!;
    const appFile = join(projectRoot, 'src', 'app.ts');
    const testFile = join(projectRoot, 'src', 'app.test.ts');
    const pageFile = join(projectRoot, 'src', 'pages', 'x', 'build', 'page.ts');
    const outFile = join(projectRoot, 'build', 'out.js');

    // Five files on disk (the tsd type test is glob-pruned too). The test file is glob-pruned and root build/ is
    // infra-pruned (below), so analyzed === 2 is exactly app.ts plus the nested
    // build route — and the route appears under no drop reason.
    expect(accounting.analyzed).toBe(2);
    const allDropped = Object.values(accounting.reasons).flatMap((r) => r!.files.map((f) => f.filePath));
    expect(allDropped).not.toContain(pageFile);
    expect(allDropped).not.toContain(appFile);

    // Root build/ is pruned (discovery's root-anchored rule fires first).
    expect(accounting.infraPruned.some((p) => p.directory === 'build')).toBe(true);

    // The test file is dropped by the default test-file glob.
    const pruned = accounting.reasons['directory pruned']?.files ?? [];
    const testEntry = pruned.find((f) => f.filePath === testFile);
    expect(testEntry, `app.test.ts should be pruned; pruned=${JSON.stringify(pruned)}`).toBeDefined();
    const excludingGlob = testEntry!.rule!;
    expect(excludingGlob).toBe(resolve(projectRoot, '**/*.test.{ts,tsx,js,jsx,mts,cts,mjs,cjs}'));
    expect(pruned.some((f) => f.filePath === pageFile)).toBe(false);

    // A tsd type test (`*.test-d.ts`) is dropped by its own default glob.
    const tsdEntry = pruned.find((f) => f.filePath === join(projectRoot, 'src', 'types.test-d.ts'));
    expect(tsdEntry?.rule).toBe(resolve(projectRoot, '**/*.test-d.{ts,tsx}'));

    // print-config — run from a DIFFERENT cwd — reports the glob that excluded it,
    // and the root-anchored build glob rather than an any-depth one.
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
    expect(excludeKey.value).toContain(resolve(projectRoot, 'build/**'));
    expect(excludeKey.value).not.toContain(resolve(projectRoot, '**/build/**'));
  }, 60_000);
});
