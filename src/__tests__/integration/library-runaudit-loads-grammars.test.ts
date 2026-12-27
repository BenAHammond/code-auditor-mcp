/**
 * The package exports `runAudit`. A library caller who imports it and calls it
 * (with no knowledge of the parser layer's two-phase init) gets a real audit:
 * the files parse and the rules judge them.
 *
 * This file deliberately never calls initParsers(): vitest gives each test file
 * its own module graph, so the grammars start unloaded here.
 *
 * Integration suite: the real runAudit on the in-memory filesystem.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { runAudit } from '../../index.js';
import { allViolations } from '../../types.js';

let project: string;

describe('runAudit as a library call', () => {
  afterAll(async () => { if (project) await rm(project, { recursive: true, force: true }); });

  it('parses the files and judges them without the caller loading any grammar', async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'ca-library-')));
    await mkdir(join(project, 'src'), { recursive: true });
    await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', main: 'src/index.ts' }));
    await writeFile(join(project, 'src/index.ts'), '/** Entry. */\nexport function main(): number {\n  return 1;\n}\n');
    await writeFile(join(project, 'src/orphan.ts'), '/** Nothing imports this. */\nexport function orphan(n: number): number {\n  return n - 1;\n}\n');

    const result = await runAudit({ projectRoot: project, scope: 'all', writeToLedger: false });

    const cov = result.metadata.coverage?.find((c) => c.ruleId === 'unreferenced-module');
    expect(cov?.state).toBe('fired');
    const files = allViolations(result)
      .filter((v) => v.rule === 'unreferenced-module').map((v) => v.file.slice(project.length + 1));
    expect(files).toEqual(['src/orphan.ts']);
  }, 60_000);
});
