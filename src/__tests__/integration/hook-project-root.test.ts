/**
 * The plugin's audit hook judges an edit in the project that holds the file: the
 * nearest directory up to CLAUDE_PROJECT_DIR with a `.codeauditor.json` or a
 * `.git`. A session opened on a folder of several repositories must not root the
 * daemon at the whole folder (one such daemon ran at 100% CPU for days); a file
 * under no marker still uses CLAUDE_PROJECT_DIR, and so does every edit in a
 * session on a repository, submodules included.
 *
 * Integration suite: the real hook logic with the CLI answered by a fake `npx`.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHook } from '../../../plugin/scripts/hook.mjs';
import { fakeHookDeps, type FakeProgram } from '../../../test/hermetic/hook.js';

let folder: string;

beforeAll(() => {
  folder = realpathSync(mkdtempSync(join(tmpdir(), 'ca-hook-root-')));
  for (const dir of ['repo-a/.git', 'repo-a/src', 'repo-b/pkg/src', 'loose', 'repo-a/vendor/sub/.git']) mkdirSync(join(folder, dir), { recursive: true });
  writeFileSync(join(folder, 'repo-b/pkg/.codeauditor.json'), '{"rules":[]}');
  for (const f of ['repo-a/src/a.ts', 'repo-b/pkg/src/b.ts', 'loose/c.ts', 'repo-a/vendor/sub/d.ts']) writeFileSync(join(folder, f), 'export const x = 1;\n');
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** The `-p` the audit hook passes to `changed` for an edit of `rel`, in a session on `session`. */
function projectPassedFor(rel: string, session = folder): string | undefined {
  const version = createHook(fakeHookDeps().deps).pluginVersion();
  const npx: FakeProgram = (args) => ({ status: 0, stdout: args.includes('--version') ? `${version}\n` : '' });
  const h = fakeHookDeps({
    env: { CLAUDE_PROJECT_DIR: session, XDG_CACHE_HOME: join(folder, '.no-cache') },
    stdin: JSON.stringify({ tool_input: { file_path: join(folder, rel) } }),
    programs: { npx },
  });
  createHook(h.deps).main(['audit']);
  const call = h.calls.find((c) => c.args.includes('changed'));
  return call?.args[call.args.lastIndexOf('-p') + 1];
}

describe('the audit hook\'s project root', () => {
  it('is the repository holding the file, not the folder the session opened', () => {
    expect(projectPassedFor('repo-a/src/a.ts')).toBe(join(folder, 'repo-a'));
  });

  it('is the nearest .codeauditor.json\'s directory', () => {
    expect(projectPassedFor('repo-b/pkg/src/b.ts')).toBe(join(folder, 'repo-b/pkg'));
  });

  it('is CLAUDE_PROJECT_DIR for a file under no marker', () => {
    expect(projectPassedFor('loose/c.ts')).toBe(folder);
  });

  it('is the session\'s repository for a submodule edit, when the session is a repository', () => {
    expect(projectPassedFor('repo-a/vendor/sub/d.ts', join(folder, 'repo-a'))).toBe(join(folder, 'repo-a'));
  });
});
