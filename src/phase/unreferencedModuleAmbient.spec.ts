/**
 * unreferenced-module and ambient declaration files. TypeScript treats a file
 * as a module only when it has a top-level import or export (TypeScript
 * handbook, Modules). `declare module '*.svg' { export default … }` and
 * `declare global { … } export {}` files are picked up from tsconfig and never
 * imported, so "nothing imports it" says nothing about them.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { parseOne } from './parseFile.js';
import { fileProducerFor, CORPUS_PRODUCERS } from './producers.js';
import { unreferencedModuleRule } from './rules/unreferencedModule.js';
import type { FileImportsFact } from '../facts/imports.js';
import { scriptEntryFiles } from '../languages/typescript/importClassification.js';

/** The files' file-imports facts, read through the real producer. */
async function importsFactsOf(files: { path: string; content: string }[]): Promise<FileImportsFact[]> {
  const producer = fileProducerFor('file-imports', 'typescript');
  if (!producer) throw new Error('no file-imports producer for typescript');
  const facts: FileImportsFact[] = [];
  for (const f of files) {
    const parsed = await parseOne(f);
    if (!parsed) throw new Error(`could not parse ${f.path}`);
    facts.push(...(producer.process(parsed) as FileImportsFact[]));
  }
  return facts;
}

/** The rule's findings over the files, with the manifest entries a run would pass. */
async function findingsOf(files: { path: string; content: string }[], packageEntryPoints: string[] = []) {
  const facts = await importsFactsOf(files);
  const reachability = CORPUS_PRODUCERS['reachability'].process({ 'file-imports': facts }, { packageEntryPoints });
  return unreferencedModuleRule.analyze({ projectRoot: '/proj', facts: { 'file-imports': facts, reachability }, formats: ['typescript'], thresholds: {} });
}

/** The project-relative files the rule reports. */
async function unreferenced(files: { path: string; content: string }[], packageEntryPoints: string[] = []): Promise<string[]> {
  return (await findingsOf(files, packageEntryPoints)).map((f) => f.file.replace(/^\/proj\//, ''));
}

const MAIN = { path: '/proj/src/main.ts', content: "import { run } from './run';\nrun();\n" };
const RUN = { path: '/proj/src/run.ts', content: 'export function run(): void {}\n' };

describe('unreferenced-module: ambient declaration files', () => {
  beforeAll(async () => { initializeLanguages(); await initParsers(); });

  it('does not report a file of ambient module declarations', async () => {
    const assets = {
      path: '/proj/src/types/assets.d.ts',
      content: "declare module '*.svg' {\n  const content: string\n  export default content\n}\n",
    };
    expect(await unreferenced([MAIN, RUN, assets])).not.toContain('src/types/assets.d.ts');
  });

  it('does not report a global augmentation whose only export is `export {}`', async () => {
    const global = {
      path: '/proj/src/global.d.ts',
      content: 'declare global {\n  interface Window { appVersion: string }\n}\nexport {}\n',
    };
    expect(await unreferenced([MAIN, RUN, global])).not.toContain('src/global.d.ts');
  });

  it('still reports a declaration file with a top-level export that nothing imports', async () => {
    const old = { path: '/proj/src/old.d.ts', content: 'export interface Legacy { id: string }\n' };
    expect(await unreferenced([MAIN, RUN, old])).toContain('src/old.d.ts');
  });

  it('still reports an ordinary module nothing imports', async () => {
    const dead = { path: '/proj/src/dead.ts', content: 'export const unused = 1;\n' };
    expect(await unreferenced([MAIN, RUN, dead])).toContain('src/dead.ts');
  });
});

describe('unreferenced-module: files a package.json script runs by path', () => {
  beforeAll(async () => { initializeLanguages(); await initParsers(); });

  const CONFIG = { path: '/proj/playwright.config.deploy.ts', content: 'export default { testDir: "tests/deploy" };\n' };
  const GEN = { path: '/proj/tools/gen.mjs', content: 'export function gen() {}\n' };
  const OLD = { path: '/proj/src/old.ts', content: 'export function old() {}\n' };

  it('reads the files script commands run or load, and not files they only read', () => {
    expect(scriptEntryFiles('/proj', {
      'test:smoke': 'playwright test --config playwright.config.deploy.ts tests/deploy/smoke.spec.ts',
      gen: 'node tools/gen.mjs out.js && echo done',
      seed: 'tsx --tsconfig=tsconfig.json ./scripts/seed.ts',
      icons: 'pnpm exec tsx src/ops/sync-icons.ts',
      direct: './bin/release.mjs --dry-run',
      lint: 'eslint deprecations.js "src/**/*.ts" --max-warnings=0',
      format: 'prettier --write src/index.ts',
    }).sort()).toEqual([
      '/proj/bin/release.mjs',
      '/proj/playwright.config.deploy.ts',
      '/proj/scripts/seed.ts',
      '/proj/src/ops/sync-icons.ts',
      '/proj/tools/gen.mjs',
    ]);
  });

  it('does not report a config or a tool file a script runs, and still reports one no script names', async () => {
    const entries = scriptEntryFiles('/proj', {
      'test:smoke': 'playwright test --config playwright.config.deploy.ts',
      gen: 'node tools/gen.mjs',
    });
    const found = await unreferenced([MAIN, RUN, CONFIG, GEN, OLD], entries);
    expect(found).not.toContain('playwright.config.deploy.ts');
    expect(found).not.toContain('tools/gen.mjs');
    expect(found).toContain('src/old.ts');
  });
});

describe('unreferenced-module: what the finding says and what to do', () => {
  beforeAll(async () => { initializeLanguages(); await initParsers(); });

  it('says excluded files were not read, and how to remove, wire or declare the module', async () => {
    const [finding] = await findingsOf([MAIN, RUN, { path: '/proj/src/a.ts', content: 'export function a() {}\n' }]);
    expect(finding.file).toBe('/proj/src/a.ts');
    expect(finding.message).toContain('Files excluded from the audit (excludePaths, such as tests) are not read and may still import it');
    const fix = finding.resolution?.summary ?? '';
    expect(fix).toContain('if only its own test imports it, delete it together with that test');
    expect(fix).toContain('import it where it belongs');
    expect(fix).toContain('run it from a package.json script');
    expect(fix).toContain('code-audit dismiss <fingerprint> --reason');
  });
});
