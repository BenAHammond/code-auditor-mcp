/**
 * A bare tsconfig `paths` alias (`components/*` → `src/components/*`) is a
 * project import, not a package: a call chain rooted at a binding imported
 * through it is project code that duplicate-code compares. The same chain
 * rooted at a real installed package (`zod`) is that package's API, and is
 * not compared.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../__tests__/runCli.js';

const dirs: string[] = [];

const chains = (from: string): string => `import { store } from '${from}';

/** First settlement. */
export const first = store.ledger().account().balance().settle();

/** Second settlement. */
export const second = store.ledger().account().balance().settle();
`;

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'ca-alias-chains-'));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  return root;
}

async function similarExpressions(root: string): Promise<Array<{ file: string; line: number }>> {
  const run = await runCli(`audit --path "${root}" -f json -o "${join(root, 'out')}"`, root);
  expect(run.exitCode).toBe(0);
  const report = JSON.parse(readFileSync(join(root, 'out', 'audit-report.json'), 'utf-8'));
  return Object.values(report.analyzerResults as Record<string, { violations?: any[] }>)
    .flatMap((r) => r.violations ?? [])
    .filter((v) => v.rule === 'dry/similar-expression')
    .map((v) => ({ file: v.file.split('/').pop(), line: v.line }));
}

afterAll(async () => {
  for (const d of dirs) try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('a chain rooted at a tsconfig paths alias', () => {
  it('is project code: duplicate-code compares the repeated chain', async () => {
    const root = project({
      'package.json': '{"name":"alias-probe","version":"1.0.0"}',
      'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"components/*":["src/components/*"]}}}',
      'src/components/store.ts': 'export const store = { ledger: () => ({ account: () => ({ balance: () => ({ settle: () => 1 }) }) }) };\n',
      'src/a.ts': chains('components/store'),
    });
    expect(await similarExpressions(root)).toEqual([{ file: 'a.ts', line: 7 }]);
  });

  it('rooted at a real installed package with no mapping, it is the package API and is not compared', async () => {
    const root = project({
      'package.json': '{"name":"pkg-probe","version":"1.0.0","dependencies":{"zod":"^3.23.0"}}',
      'node_modules/zod/package.json': '{"name":"zod","version":"3.23.0","main":"index.js"}',
      'node_modules/zod/index.js': 'module.exports = {};\n',
      'src/a.ts': chains('zod'),
    });
    expect(await similarExpressions(root)).toEqual([]);
  });
});
