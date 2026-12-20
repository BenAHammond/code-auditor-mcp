/**
 * A module-boundary rule judges an import by where it resolves, with the
 * import graph's own resolution: an ESM `./x.js` specifier of a .ts file and
 * a tsconfig-alias specifier are judged like an extensionless relative one.
 * Hermetic: in-memory project through the real audit runner.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAuditRunner } from '../auditRunner.js';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';

const dirs: string[] = [];
beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const RULE = { id: 'lib-not-ui', kind: 'module-boundary' as const, severity: 'high' as const, from: 'src/lib/**', to: 'src/ui/**' };

/** Audit a project with `helper` as src/lib/helper.ts; return the lines lib-not-ui reports. */
async function boundaryLines(helper: string): Promise<number[]> {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-boundary-')));
  dirs.push(dir);
  const files: Record<string, string> = {
    'package.json': '{"name":"mb","type":"module"}\n',
    'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@/*":["src/*"]}}}\n',
    'src/ui/button.ts': 'export function Button(): number {\n  return 1;\n}\n',
    'src/lib/other.ts': 'export function other(): number {\n  return 2;\n}\n',
    'src/lib/helper.ts': helper,
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), content);
  }
  const result = await createAuditRunner({ projectRoot: dir, rules: [RULE] }).run();
  const invariants = result.analyzerResults?.invariants;
  expect(invariants, 'the invariants analyzer ran').toBeDefined();
  return (invariants.violations ?? [])
    .filter((v: { rule?: string; ruleId?: string }) => (v.rule ?? v.ruleId) === RULE.id)
    .map((v: { line: number }) => v.line)
    .sort((a: number, b: number) => a - b);
}

describe('module-boundary judges imports by where they resolve', () => {
  it('judges an ESM `.js` import of a .ts file', async () => {
    expect(await boundaryLines("// lib\nimport { Button } from '../ui/button.js';\nexport const x = Button;\n")).toEqual([2]);
  });

  it('judges a tsconfig alias import', async () => {
    expect(await boundaryLines("// lib\n\nimport { Button } from '@/ui/button';\nexport const x = Button;\n")).toEqual([3]);
  });

  it('still judges an extensionless relative import', async () => {
    expect(await boundaryLines("import { Button } from '../ui/button';\nexport const x = Button;\n")).toEqual([1]);
  });

  it('does not judge imports that stay on the allowed side', async () => {
    expect(await boundaryLines("import { other } from '../lib/other.js';\nimport { other as o2 } from '@/lib/other';\nexport const x = other() + o2();\n")).toEqual([]);
  });
});
