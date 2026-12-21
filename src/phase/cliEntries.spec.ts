/**
 * declaredCliEntries: the files a package.json `bin` names, read in the
 * producer layer so harness-tampering judges data. Writes go to the hermetic
 * in-memory overlay.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tempDir } from '../__tests__/helpers/tempDir.js';
import { declaredCliEntries } from './cliEntries.js';
import { detectHarnessTampering } from './rules/shortcuts.js';
import type { HarnessTamperingFact } from './types.js';

function project(bin: unknown): string {
  const root = tempDir('ca-cli-entries-');
  mkdirSync(path.join(root, 'bin'), { recursive: true });
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'x', bin }));
  return root;
}

describe('declaredCliEntries', () => {
  it('names a file a string bin points at, and not its neighbours', () => {
    const root = project('./bin/cli.js');
    expect(declaredCliEntries(['bin/cli.js', 'src/lib.js'], root)).toEqual(['bin/cli.js']);
  });

  it('names every file an object bin points at', () => {
    const root = project({ a: 'bin/a.js', b: './bin/b.js' });
    expect(declaredCliEntries(['bin/a.js', 'bin/b.js', 'bin/c.js'], root).sort()).toEqual(['bin/a.js', 'bin/b.js']);
  });

  it('names nothing when the manifest has no bin or is unreadable', () => {
    expect(declaredCliEntries(['bin/cli.js'], project(undefined))).toEqual([]);
    const root = project('./bin/cli.js');
    writeFileSync(path.join(root, 'package.json'), '{ not json');
    expect(declaredCliEntries(['bin/cli.js'], root)).toEqual([]);
  });
});

describe('harness-tampering reads declared CLI entries', () => {
  beforeAll(() => initializeLanguages());
  const exit = (file: string): HarnessTamperingFact => ({
    file, line: 3, column: 1, kind: 'process-exit', construct: 'process.exit', entryFile: false, language: 'typescript',
  } as HarnessTamperingFact);

  it('skips a process exit in a declared entry and reports one elsewhere', () => {
    const findings = detectHarnessTampering([exit('bin/cli.js'), exit('src/lib.js')], () => false, '/repo', new Set(['bin/cli.js']));
    expect(findings.map((f) => f.file)).toEqual(['src/lib.js']);
  });
});
