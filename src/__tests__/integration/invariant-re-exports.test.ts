/**
 * A re-export (`export … from 'm'`) depends on `m` exactly as an import does,
 * so module-boundary and import-ban judge it. They once read only imports, so
 * any boundary could be crossed by re-exporting from the forbidden module.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, writeFile, mkdir, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const RULES = {
  rules: [
    { id: 'app-not-internal', kind: 'module-boundary', severity: 'critical', from: 'src/app/**', to: 'src/internal/**', message: 'app reaches internal' },
    { id: 'no-lodash', kind: 'import-ban', severity: 'critical', module: 'lodash', message: 'lodash is banned' },
  ],
};

/** Invariant findings as `rule file:line`, sorted. */
async function invariantFindings(files: Record<string, string>): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-reexport-'));
  try {
    await writeFile(join(dir, '.codeauditor.json'), JSON.stringify(RULES));
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(join(dir, rel, '..'), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    const ids = new Set(RULES.rules.map((r) => r.id));
    return Object.values(result.analyzerResults ?? {})
      .flatMap((a) => a.violations ?? [])
      .filter((v) => ids.has(v.rule))
      .map((v) => `${v.rule} ${v.file.replace(`${dir}/`, '')}:${v.line}`)
      .sort();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const INTERNAL = { 'src/internal/secret.ts': 'export const secret = 1;\nexport type Secret = number;\n' };

describe('invariants judge re-exports as imports', () => {
  it('module-boundary reports each re-export form at its line', async () => {
    const got = await invariantFindings({
      ...INTERNAL,
      'src/app/barrel.ts': [
        "export { secret } from '../internal/secret.js';",
        "export * from '../internal/secret.js';",
        "export * as ns from '../internal/secret.js';",
        "export type { Secret } from '../internal/secret.js';",
        '',
      ].join('\n'),
    });
    expect(got).toEqual([1, 2, 3, 4].map((l) => `app-not-internal src/app/barrel.ts:${l}`));
  });

  it('import-ban reports a re-export of the banned module', async () => {
    const got = await invariantFindings({ 'src/app/util.ts': "export { debounce } from 'lodash';\n" });
    expect(got).toEqual(['no-lodash src/app/util.ts:1']);
  });

  it('an allowed re-export raises nothing, and the import form still fires', async () => {
    const got = await invariantFindings({
      ...INTERNAL,
      'src/app/shared.ts': 'export const shared = 2;\n',
      'src/app/barrel.ts': "export { shared } from './shared.js';\n",
      'src/app/direct.ts': "import { secret } from '../internal/secret.js';\nexport const v = secret;\n",
    });
    expect(got).toEqual(['app-not-internal src/app/direct.ts:1']);
  });
});
