/**
 * The plugin's audit hook judges an edit in the project that holds the file: the
 * nearest directory up to CLAUDE_PROJECT_DIR with a `.codeauditor.json` or a
 * `.git`. A session opened on a folder of several repositories must not root the
 * daemon at the whole folder (one such daemon ran at 100% CPU for days); a file
 * under no marker, and a single-repository session, still use CLAUDE_PROJECT_DIR.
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
  for (const dir of ['repo-a/.git', 'repo-a/src', 'repo-b/pkg/src', 'loose']) mkdirSync(join(folder, dir), { recursive: true });
  writeFileSync(join(folder, 'repo-b/pkg/.codeauditor.json'), '{"rules":[]}');
  for (const f of ['repo-a/src/a.ts', 'repo-b/pkg/src/b.ts', 'loose/c.ts']) writeFileSync(join(folder, f), 'export const x = 1;\n');
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** The `-p` the audit hook passes to `changed` for an edit of `rel`. */
function projectPassedFor(rel: string): string | undefined {
  const version = createHook(fakeHookDeps().deps).pluginVersion();
  const npx: FakeProgram = (args) => ({ status: 0, stdout: args.includes('--version') ? `${version}\n` : '' });
  const h = fakeHookDeps({
    env: { CLAUDE_PROJECT_DIR: folder, XDG_CACHE_HOME: join(folder, '.no-cache') },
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
});
