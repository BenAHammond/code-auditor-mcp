/**
 * A scoped run's import corpus is the in-scope files plus what the index last
 * saw. Files added or deleted since that sync are corrected by probing only
 * the paths the in-scope files' relative imports could resolve to, through
 * the run's source layer, never by listing a directory.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { scopedImportCorpus, type CorpusProbe } from '../scopedCorpus.js';
import { initializeLanguages } from '../../languages/index.js';
import { classifyImportSpecifier } from '../../languages/typescript/importClassification.js';

/** A source layer over a fixed file map that records every path probed. */
function layer(files: Record<string, string>): CorpusProbe & { probed: string[] } {
  const probed: string[] = [];
  return {
    probed,
    read: async (file) => files[file] ?? null,
    exists: async (file) => { probed.push(file); return file in files; },
  };
}

const PROBE = '/app/src/phase/probe.ts';

// Import candidates are read by each file's language: the adapters must be registered.
beforeAll(() => {
  initializeLanguages();
});

describe('scopedImportCorpus', () => {
  it('a file added since the last sync resolves', async () => {
    const tree = layer({ [PROBE]: "import { walk } from '../languages/astUtils.js';\n", '/app/src/languages/astUtils.ts': '' });
    const corpus = await scopedImportCorpus([PROBE], ['/app/src/phase/other.ts'], tree);
    expect(classifyImportSpecifier('../languages/astUtils.js', PROBE, new Set(corpus)))
      .toEqual({ classification: 'internal-resolved', resolvedPath: '/app/src/languages/astUtils.ts' });
  });

  it('a file deleted since the last sync no longer resolves', async () => {
    const tree = layer({ [PROBE]: "import { walk } from '../utils/astUtils.js';\n" });
    const corpus = await scopedImportCorpus([PROBE], ['/app/src/utils/astUtils.ts'], tree);
    expect(corpus).not.toContain('/app/src/utils/astUtils.ts');
    expect(classifyImportSpecifier('../utils/astUtils.js', PROBE, new Set(corpus)).classification).toBe('internal-broken');
  });

  it('probes only the paths the in-scope imports could resolve to', async () => {
    const tree = layer({ [PROBE]: "import a from './a.js';\nexport * from './b';\nconst c = require('./c');\nimport('react');\n" });
    await scopedImportCorpus([PROBE], [], tree);
    expect(new Set(tree.probed.map((p) => p.replace(/(?:\/index)?(?:\.d)?\.\w+$/, '')))).toEqual(
      new Set(['/app/src/phase/a', '/app/src/phase/b', '/app/src/phase/c']),
    );
  });

  it('keeps indexed files the in-scope imports do not name', async () => {
    const tree = layer({ [PROBE]: '' });
    expect(await scopedImportCorpus([PROBE], ['/app/src/x.ts'], tree)).toEqual(['/app/src/phase/probe.ts', '/app/src/x.ts']);
  });
});
