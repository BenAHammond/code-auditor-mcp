/**
 * `excludePatterns` means one thing on both DRY paths: the legacy
 * `UniversalDRYAnalyzer` class and the pipeline's DRY rules match the
 * configured globs with picomatch, relative to the project root — the same
 * matcher `excludePaths` uses. The legacy class once used a hand-rolled
 * glob-to-regex that read `{a,b}` as literal braces and matched a root-relative
 * pattern (`b.ts`) against the absolute path, so neither form excluded anything.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { join, basename } from 'path';
import { tmpdir } from 'os';
import { initParsers, initializeLanguages } from '../languages/index.js';
import { UniversalDRYAnalyzer } from '../analyzers/universal/UniversalDRYAnalyzer.js';
import { analyzeDry, buildCodeBlocks } from '../phase/runner.js';

/** A function long enough (> the 15-line floor), written twice per file. */
function block(name: string): string {
  const lines = [`export function ${name}(items: number[]): number {`, '  let total = 0;'];
  for (let i = 0; i < 18; i++) lines.push(`  total += items[${i}] * ${i + 1};`);
  lines.push('  return total;', '}', '');
  return lines.join('\n');
}

let dir: string;
let files: string[];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  dir = await mkdtemp(join(tmpdir(), 'ca-dry-exclude-spec-'));
  files = [];
  for (const name of ['a', 'b', 'c']) {
    const file = join(dir, `${name}.ts`);
    await writeFile(file, block(`${name}1`) + block(`${name}2`));
    files.push(file);
  }
}, 30_000);

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function legacyCited(excludePatterns: string[]): Promise<string[]> {
  const result = await new UniversalDRYAnalyzer().analyze(files, { excludePatterns, projectRoot: dir });
  return [...new Set(result.violations.map((v) => basename(v.file)))].sort();
}

async function pipelineCited(excludePatterns: string[]): Promise<string[]> {
  const { readFile } = await import('fs/promises');
  const inputs = await Promise.all(files.map(async (path) => ({ path, content: await readFile(path, 'utf8') })));
  const blocks = await buildCodeBlocks(inputs as never);
  const findings = await analyzeDry([], [], blocks, { excludePatterns }, dir);
  return [...new Set(findings.map((f) => basename(f.file)))].sort();
}

describe.each([
  ['legacy UniversalDRYAnalyzer', legacyCited],
  ['pipeline DRY rules', pipelineCited],
])('%s — excludePatterns', (_label, cited) => {
  it('reports every file when nothing is excluded (non-vacuous)', async () => {
    expect(await cited([])).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  it('a globstar pattern excludes the file it names', async () => {
    expect(await cited(['**/b.ts'])).toEqual(['a.ts', 'c.ts']);
  });

  it('a root-relative pattern excludes the file it names', async () => {
    expect(await cited(['b.ts'])).toEqual(['a.ts', 'c.ts']);
  });

  it('a brace-alternation pattern excludes every alternative', async () => {
    expect(await cited(['{a,b}.ts'])).toEqual(['c.ts']);
  });
});
