/**
 * `analyzerConfigs.dry.excludePatterns` removes the files it names from every
 * DRY finding the audit reports, matched as standard globs (picomatch,
 * relative to the project root — the matcher `excludePaths` uses). The DRY
 * rules once matched them with a hand-rolled glob-to-regex that read `{a,b}`
 * as literal braces and matched a root-relative pattern (`b.ts`) against the
 * absolute path, so those patterns excluded nothing.
 *
 * Integration suite — real runAudit() + WASM.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { join, basename } from 'path';
import { tmpdir } from 'os';

import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** A function long enough (> minLineThreshold) to count as a duplicated block. */
function block(name: string): string {
  const lines = [`export function ${name}(items: number[]): number {`, '  let total = 0;'];
  for (let i = 0; i < 18; i++) lines.push(`  total += items[${i}] * ${i + 1};`);
  lines.push('  return total;', '}', '');
  return lines.join('\n');
}

async function dryCitedFiles(config: unknown): Promise<Set<string>> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-dry-exclude-'));
  const xdg = await mkdtemp(join(tmpdir(), 'ca-dry-exclude-xdg-'));
  const origXdg = process.env.XDG_CACHE_HOME;
  try {
    process.env.XDG_CACHE_HOME = xdg;
    if (config !== undefined) await writeFile(join(dir, '.codeauditor.json'), JSON.stringify(config));
    // Same block twice per file, so a per-file comparison sees it.
    await writeFile(join(dir, 'a.ts'), block('a1') + block('a2'));
    await writeFile(join(dir, 'b.ts'), block('b1') + block('b2'));
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all', enabledAnalyzers: ['dry'] });
    const dry = result.analyzerResults['dry'];
    expect(dry).toBeDefined();
    return new Set(dry.violations.map((v) => basename(v.file)));
  } finally {
    if (origXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = origXdg;
    await rm(dir, { recursive: true, force: true });
    await rm(xdg, { recursive: true, force: true });
  }
}

describe('analyzerConfigs.dry.excludePatterns', () => {
  it('without the config, both files carry DRY findings (non-vacuous)', async () => {
    const cited = await dryCitedFiles(undefined);
    expect(cited.has('a.ts')).toBe(true);
    expect(cited.has('b.ts')).toBe(true);
  });

  it('a configured pattern removes the file it names from DRY findings', async () => {
    const cited = await dryCitedFiles({ analyzerConfigs: { dry: { excludePatterns: ['**/b.ts'] } } });
    expect(cited.has('a.ts')).toBe(true);
    expect(cited.has('b.ts')).toBe(false);
  });

  it('a root-relative pattern matches against the path under the project root', async () => {
    const cited = await dryCitedFiles({ analyzerConfigs: { dry: { excludePatterns: ['b.ts'] } } });
    expect(cited.has('a.ts')).toBe(true);
    expect(cited.has('b.ts')).toBe(false);
  });

  it('a brace-alternation pattern matches as a standard glob', async () => {
    const cited = await dryCitedFiles({ analyzerConfigs: { dry: { excludePatterns: ['{a,b}.ts'] } } });
    expect(cited.has('a.ts')).toBe(false);
    expect(cited.has('b.ts')).toBe(false);
  });
});
