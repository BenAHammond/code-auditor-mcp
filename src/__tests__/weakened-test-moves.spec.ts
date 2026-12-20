/**
 * weakened-test through the real runner: an assertion the edit moves into a
 * new (untracked) test file is not a weakening; one it drops still is.
 * Hermetic: in-memory project, canned git.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeGit, resetGit } from '../../test/hermetic/git.js';
import { runAudit } from '../auditRunner.js';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';

type Violation = { rule?: string; file: string; line: number; message: string };
const violationsOf = (result: { analyzerResults?: Record<string, { violations?: Violation[] }> }): Violation[] =>
  Object.values(result.analyzerResults ?? {}).flatMap((a) => a.violations ?? []);

const ASSERTION = '  expect(price(2)).toBe(4);';
const dirs: string[] = [];
beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});
afterEach(() => resetGit());
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/**
 * A project whose edit changes src/price.ts (line 3) and removes ASSERTION
 * from src/price.spec.ts; `moveTo` names an untracked new test file that
 * holds the same assertion, or nothing.
 */
async function weakened(moveTo?: string): Promise<Violation[]> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-weak-move-')));
  dirs.push(dir);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"name":"wm","type":"module"}\n');
  writeFileSync(join(dir, 'src/price.ts'), '/** p */\nexport function price(n: number): number {\n  return n * 2;\n}\n');
  writeFileSync(join(dir, 'src/price.spec.ts'), "import { it } from 'vitest';\nit('p', () => {\n});\n");
  if (moveTo) writeFileSync(join(dir, moveTo), `import { it, expect } from 'vitest';\nimport { price } from './price.js';\nit('p', () => {\n${ASSERTION}\n});\n`);
  const diff = [
    'diff --git a/src/price.ts b/src/price.ts', '--- a/src/price.ts', '+++ b/src/price.ts', '@@ -3 +3 @@', '-  return n + n;', '+  return n * 2;',
    'diff --git a/src/price.spec.ts b/src/price.spec.ts', '--- a/src/price.spec.ts', '+++ b/src/price.spec.ts', '@@ -3 +2,0 @@', `-${ASSERTION}`, '',
  ].join('\n');
  fakeGit(({ args }) => {
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${dir}\n`;
    if (args[0] === 'rev-parse' && args[1] === '--verify') return '0123456789abcdef0123456789abcdef01234567\n';
    if (args[0] === 'diff' && args.includes('-U0')) {
      const files = args.slice(args.indexOf('--') + 1);
      return files.includes('.') || files.some((f) => f.endsWith('price.ts')) ? diff : '';
    }
    if (args[0] === 'ls-files' && args.includes('--others') && !args.includes('--ignored')) {
      if (args.includes('--full-name')) return moveTo && args.some((a) => a.endsWith(moveTo)) ? `${moveTo}\n` : '';
      return moveTo ? `${moveTo}\n` : '';
    }
    return '';
  });
  const result = await runAudit({ projectRoot: dir, scope: [join(dir, 'src/price.ts')] } as never);
  return violationsOf(result).filter((v) => v.rule === 'weakened-test');
}

describe('weakened-test and moved assertions', () => {
  it('does not report an assertion moved into a new untracked test file', async () => {
    expect(await weakened('src/price.moved.spec.ts')).toEqual([]);
  });

  it('still reports the assertion when nothing in the edit adds it back', async () => {
    const found = await weakened();
    expect(found.map((v) => v.message.includes('expect(price(2)).toBe(4);'))).toEqual([true]);
  });
});
