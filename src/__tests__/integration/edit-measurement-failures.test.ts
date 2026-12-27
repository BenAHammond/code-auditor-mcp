/**
 * A scoped audit measures every edit diff from one base, and a git failure
 * while diffing is reported, never a crash. Through a real `runAudit` with
 * canned git:
 * - a repository with no commit yet: the edit is measured from git's empty
 *   tree, and the config/test diffs are too (`git diff HEAD` would fail there)
 * - git cannot produce the repo-wide diff (a buffer overflow or timeout) while
 *   the audited files' own diff works: the edit-scoped rules are not run, and
 *   their coverage says why
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeGit, gitCalls, type GitCall } from '../../../test/hermetic/git.js';
import { runAudit } from '../../auditRunner.js';

/** git's well-known empty tree, which a repository with no commit is measured from. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

let dir = '';
let file = '';

type Coverage = { ruleId: string; state: string; reason?: string };

/** The weakened-test rule's coverage entry: it reads the edit's test diffs. */
async function weakenedTestCoverage(): Promise<Coverage> {
  const result = (await runAudit({ projectRoot: dir, scope: [file] } as never)) as { metadata: { coverage?: Coverage[] } };
  const entry = result.metadata.coverage?.find((c) => c.ruleId === 'weakened-test');
  expect(entry, 'weakened-test has a coverage entry').toBeDefined();
  return entry;
}

/** True for a `git diff` over the whole work tree (`-- .`), not the audited files. */
const isRepoWideDiff = ({ args }: GitCall): boolean => args[0] === 'diff' && args[args.length - 1] === '.' && args[args.length - 2] === '--';

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-edit-measure-')));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'package.json'), '{"name":"shop","type":"module"}\n');
  file = join(dir, 'src', 'cart.ts');
  writeFileSync(file, '/** The cart total. */\nexport function total(prices: number[]): number {\n  return prices.reduce((a, b) => a + b, 0);\n}\n');
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('edit measurement', () => {
  it('measures a repository with no commit from the empty tree, config and test diffs included', async () => {
    fakeGit((call) => {
      const { args } = call;
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${dir}\n`;
      if (args[0] === 'rev-parse') return undefined; // no HEAD yet
      if (args[0] === 'diff') return args.includes('HEAD') ? undefined : ''; // `git diff HEAD`: bad revision
      if (args[0] === 'ls-files') return args.includes('--full-name') ? 'src/cart.ts\n' : 'src/cart.ts\npackage.json\n';
      return undefined;
    });
    const coverage = await weakenedTestCoverage();
    expect(coverage?.state).not.toBe('notApplicable');
    const repoWide = gitCalls().filter(isRepoWideDiff);
    expect(repoWide.length).toBeGreaterThan(0);
    expect(repoWide.every((c) => c.args.includes(EMPTY_TREE))).toBe(true);
  });

  it('reports the edit unavailable, with git\'s reason, when the repo-wide diff fails', async () => {
    fakeGit((call) => {
      const { args } = call;
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${dir}\n`;
      if (args[0] === 'rev-parse') return '0123456789abcdef0123456789abcdef01234567\n';
      if (isRepoWideDiff(call)) throw new Error('spawnSync git ENOBUFS');
      if (args[0] === 'diff') return '';
      if (args[0] === 'ls-files') return '';
      return undefined;
    });
    const coverage = await weakenedTestCoverage();
    expect(coverage?.state).toBe('notApplicable');
    expect(coverage?.reason).toContain('git could not diff the work tree against HEAD: spawnSync git ENOBUFS');
  });
});
