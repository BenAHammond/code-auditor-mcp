/**
 * Which call chains start at a package's API (and so are not the project's own
 * repeated logic): a chain rooted at a binding imported from a package is; one
 * rooted at an alias import (`@/lib/db`, `~/lib/db`) is the project's code.
 */
import { tempDir } from '../__tests__/helpers/tempDir.js';
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { TreeSitterTypeScriptAdapter } from '../languages/typescript/TreeSitterTypeScriptAdapter.js';
import { extractCodeBlocks } from './codeBlocks.js';
import type { AstFile } from './types.js';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

async function chainsOf(source: string, file = '/p/src/report.ts'): Promise<Map<string, boolean>> {
  const adapter = new TreeSitterTypeScriptAdapter();
  const ast = await adapter.parse(file, source);
  const blocks = extractCodeBlocks({ file, source, ast, adapter, format: 'typescript' } as unknown as AstFile);
  const out = new Map<string, boolean>();
  for (const b of blocks) {
    if (b.kind === 'fragment' && b.fragmentKind === 'chain') out.set(b.text.split('.')[0], b.rootsAtLibrary === true);
  }
  return out;
}

describe('extractCodeBlocks — chains rooted at a package', () => {
  it('reads a package import as a library and an alias import as project code', async () => {
    const chains = await chainsOf([
      "import { z } from 'zod';",
      "import { db } from '@/lib/db';",
      "import { store } from '~/lib/store';",
      "export const schema = z.object({}).strict().optional();",
      "export const rows = db.select().from().where();",
      "export const saved = store.open().write().close();",
    ].join('\n'));
    expect(chains.get('z')).toBe(true);
    expect(chains.get('db')).toBe(false);
    expect(chains.get('store')).toBe(false);
  });
});

describe('extractCodeBlocks — a bare tsconfig `paths` alias', () => {
  /** A project whose tsconfig maps `components/*` to `src/components/*`. */
  function aliasedProject(): string {
    const root = tempDir('ca-paths-');
    writeFileSync(path.join(root, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { 'components/*': ['src/components/*'] } },
    }));
    mkdirSync(path.join(root, 'src'), { recursive: true });
    return path.join(root, 'src', 'a.ts');
  }

  it('reads a chain rooted at a `paths` alias import as project code, though the alias is a valid package name', async () => {
    const chains = await chainsOf([
      "import { store } from 'components/store';",
      "export const x = store.open().write().close();",
    ].join('\n'), aliasedProject());
    expect(chains.get('store')).toBe(false);
  });

  it('still reads a real package with no mapping as the package\'s API', async () => {
    const chains = await chainsOf([
      "import { z } from 'zod';",
      "export const schema = z.object({}).strict().optional();",
    ].join('\n'), aliasedProject());
    expect(chains.get('z')).toBe(true);
  });
});
