/**
 * weakened-test through the real runner: an assertion the edit moves into a
 * new (untracked) test file is not a weakening; one it drops still is. A
 * dropped assertion sits on the code the test exercised, or on the test file
 * when the edit changed no source of the test's name.
 * Hermetic: in-memory project, canned git.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fakeGit, resetGit } from '../../../test/hermetic/git.js';
import { runAudit } from '../../auditRunner.js';
import type { AuditResult } from '../../types.js';
import { findingsOf } from '../../../test/hermetic/audit.js';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';
import { allViolations } from '../../types.js';

const GO_IMPORT_TESTING = 'import "testing"';
const LINE_4_HUNK = '@@ -4 +4 @@';
const SVC_GO_MOD = 'module example.com/svc\n\ngo 1.22\n';
const STORE_PACKAGE = 'package store';
const SHAPE_TEST_OPENER = "it('shape', () => {";

type Violation = { rule?: string; file: string; line: number; message: string };
const violationsOf = (result: { analyzerResults?: Record<string, { violations?: Violation[] }> }): Violation[] =>
  allViolations(result);

const ASSERTION = '  expect(price(2)).toBe(4);';
/** What the canned `git rev-parse --verify` answers. */
const FAKE_HEAD = '0123456789abcdef0123456789abcdef01234567\n';
/** src/price.ts after the edit. */
const PRICE_IMPORT = "import { price } from './price.js';";
const PRICE_SOURCE = '/** p */\nexport function price(n: number): number {\n  return n * 2;\n}\n';
/** src/price.spec.ts after an edit that removes its only assertion. */
const EMPTY_SPEC = "import { it } from 'vitest';\nit('p', () => {\n});\n";
/** The diff header of src/price.spec.ts. */
const SPEC_HEADER = ['diff --git a/src/price.spec.ts b/src/price.spec.ts', '--- a/src/price.spec.ts', '+++ b/src/price.spec.ts'];
/** A hunk header for an edit that replaces line 2. */
const LINE_2_HUNK = '@@ -2 +2 @@';
const LINE_3_HUNK = '@@ -3 +3 @@';
/** A hunk header for an edit that replaces three opening lines with two. */
const THREE_TO_TWO_HUNK = '@@ -1,3 +1,2 @@';
/** The hunk header of an edit that removes line 2 (an import). */
const LINE_2_REMOVED = '@@ -2 +1,0 @@';
/** The edit's change to src/price.ts (line 3). */
const PRICE_HUNK = ['diff --git a/src/price.ts b/src/price.ts', '--- a/src/price.ts', '+++ b/src/price.ts', LINE_3_HUNK, '-  return n + n;', '+  return n * 2;'];
const dirs: string[] = [];

/** A fresh workspace holding `files` (path → text; an undefined text is left out), registered for cleanup, by its real path. */
function workspace(prefix: string, files: Readonly<Record<string, string | undefined>> = {}): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  for (const [file, text] of Object.entries(files)) {
    if (text === undefined) continue;
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

/** One file of an edit: its path and its lines. */
interface EditFile { path: string; lines: readonly string[] }

/**
 * The weakened-test findings of an edit that changes `changed` (by `changedHunk`)
 * and deletes the test `test`; with `subjectDeleted`, it also deletes `subject`,
 * which otherwise stays in the workspace with `files`.
 */
async function deletedTestAndSubject(prefix: string, opts: {
  files: Readonly<Record<string, string>>; changed: string; changedHunk: readonly string[];
  test: EditFile; subject: EditFile; subjectDeleted: boolean;
}): Promise<Violation[]> {
  const { files, changed, changedHunk, test, subject, subjectDeleted } = opts;
  const dir = workspace(prefix, { ...files, [subject.path]: subjectDeleted ? undefined : `${subject.lines.join('\n')}\n` });
  const diff = [
    ...changedHunk,
    ...deletionHunk(test.path, test.lines),
    ...(subjectDeleted ? deletionHunk(subject.path, subject.lines) : []),
    '',
  ].join('\n');
  stubEdit(dir, diff, subjectDeleted ? [test.path, subject.path] : [test.path]);
  return weakenedFindings(dir, changed);
}

/** The weakened-test findings of an audit of `scope` (paths relative to `dir`), with their paths relative to `dir`. */
async function weakenedFindings(dir: string, ...scope: string[]): Promise<Violation[]> {
  const result = await runAudit({ projectRoot: dir, scope: scope.map((f) => join(dir, f)) } as never);
  return violationsOf(result).filter((v) => v.rule === 'weakened-test').map((v) => ({ ...v, file: v.file.replace(`${dir}/`, '') }));
}

/** The unified-diff lines of an edit that deletes `file`, whose text was `lines`. */
const deletionHunk = (file: string, lines: readonly string[]): string[] => [
  `diff --git a/${file} b/${file}`, 'deleted file mode 100644', `--- a/${file}`, '+++ /dev/null', `@@ -1,${lines.length} +0,0 @@`,
  ...lines.map((l) => `-${l}`),
];

/** Stub git for an edit in `dir`: its `-U0` diff and the files it deletes. */
function stubEdit(dir: string, diff: string, deleted: readonly string[] = []): void {
  fakeGit(({ args }) => {
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${dir}\n`;
    if (args[0] === 'rev-parse' && args[1] === '--verify') return FAKE_HEAD;
    if (args[0] === 'diff' && args.includes('--diff-filter=D')) return deleted.map((f) => `${f}\n`).join('');
    if (args[0] === 'diff' && args.includes('-U0')) return diff;
    return '';
  });
}
beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});
afterEach(() => resetGit());
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/**
 * A project whose edit changes `source` (src/price.ts by default, line 3) and
 * removes ASSERTION from src/price.spec.ts (old line 3); `moveTo` names an
 * untracked new test file that holds the same assertion, or nothing;
 * `unreadable` names an edited test file that is a directory on disk, so its
 * text after the edit cannot be read.
 */
async function weakenedRun(
  { moveTo, source = 'src/price.ts', specAdds = false, unreadable }: { moveTo?: string; source?: string; specAdds?: boolean; unreadable?: string } = {},
): Promise<{ found: Violation[]; diagnostics: NonNullable<AuditResult['metadata']['diagnostics']> }> {
  const dir = workspace('ca-weak-move-', {
    'package.json': '{"name":"wm","type":"module"}\n',
    'src/price.ts': PRICE_SOURCE,
    'src/price.spec.ts': specAdds ? "import { it } from 'vitest';\nit('p', () => {\n  const unused = 1;\n});\n" : EMPTY_SPEC,
    ...(source !== 'src/price.ts' ? { [source]: '/** d */\nexport const LIMIT = 3;\n' } : {}),
    ...(moveTo ? { [moveTo]: `import { it, expect } from 'vitest';\nimport { price } from './price.js';\nit('p', () => {\n${ASSERTION}\n});\n` } : {}),
  });
  if (unreadable) mkdirSync(join(dir, unreadable), { recursive: true });
  const unreadableHunk = unreadable
    ? [`diff --git a/${unreadable} b/${unreadable}`, `--- a/${unreadable}`, `+++ b/${unreadable}`, LINE_2_HUNK, '-  expect(a).toBe(1);', '+  expect(a).toBe(2);']
    : [];
  const diff = [
    ...(source === 'src/price.ts'
      ? PRICE_HUNK
      : [`diff --git a/${source} b/${source}`, `--- a/${source}`, `+++ b/${source}`, LINE_2_HUNK, '-export const LIMIT = 2;', '+export const LIMIT = 3;']),
    ...SPEC_HEADER, ...(specAdds ? [LINE_3_HUNK, `-${ASSERTION}`, '+  const unused = 1;'] : ['@@ -3 +2,0 @@', `-${ASSERTION}`]),
    ...unreadableHunk, '',
  ].join('\n');
  fakeGit(({ args }) => {
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${dir}\n`;
    if (args[0] === 'rev-parse' && args[1] === '--verify') return FAKE_HEAD;
    if (args[0] === 'diff' && args.includes('-U0')) {
      const files = args.slice(args.indexOf('--') + 1);
      return files.includes('.') || files.some((f) => f.endsWith(source) || f.endsWith('price.spec.ts')) ? diff : '';
    }
    if (args[0] === 'ls-files' && args.includes('--others') && !args.includes('--ignored')) {
      if (args.includes('--full-name')) return moveTo && args.some((a) => a.endsWith(moveTo)) ? `${moveTo}\n` : '';
      return moveTo ? `${moveTo}\n` : '';
    }
    return '';
  });
  // `changed` scopes every file the edit touches; a removal-only test file adds no line to judge.
  const scope = specAdds ? [join(dir, source), join(dir, 'src/price.spec.ts')] : [join(dir, source)];
  const result = await runAudit({ projectRoot: dir, scope } as never);
  return { found: findingsOf(result, dir, 'weakened-test'), diagnostics: result.metadata.diagnostics ?? [] };
}

/** {@link weakenedRun}'s weakened-test findings. */
const weakened = async (options?: Parameters<typeof weakenedRun>[0]): Promise<Violation[]> => (await weakenedRun(options)).found;

describe('weakened-test and moved assertions', () => {
  it('does not report an assertion moved into a new untracked test file', async () => {
    expect(await weakened({ moveTo: 'src/price.moved.spec.ts' })).toEqual([]);
  });

  it('still reports the assertion when nothing in the edit adds it back', async () => {
    const found = await weakened();
    expect(found.map((v) => v.message.includes('expect(price(2)).toBe(4);'))).toEqual([true]);
  });
});

describe('an edited test file that cannot be read', () => {
  it('still judges the rest of the edit, and names the file it could not judge', async () => {
    const { found, diagnostics } = await weakenedRun({ unreadable: 'src/locked.spec.ts' });
    expect(found.map((v) => v.message.includes('expect(price(2)).toBe(4);'))).toEqual([true]);
    const unread = diagnostics.filter((d) => d.details?.cause === 'unreadable-edit');
    expect(unread.map((d) => d.message)).toEqual([
      expect.stringMatching(/src\/locked\.spec\.ts is part of the edit but could not be read \(EISDIR\): weakened-test and flaky-mask could not judge it\./),
    ]);
  });
  it('outside a git work tree the edit is empty and the audit still runs', async () => {
    const dir = workspace('ca-weak-nogit-', { 'src/price.ts': PRICE_SOURCE, 'src/price.spec.ts': EMPTY_SPEC });
    // No fakeGit: every git call answers "not a git repository".
    const result = await runAudit({ projectRoot: dir, scope: [join(dir, 'src/price.ts')] } as never);
    expect(findingsOf(result, dir, 'weakened-test')).toEqual([]);
    expect((result.metadata.diagnostics ?? []).filter((d) => d.details?.cause === 'unreadable-edit')).toEqual([]);
    expect(result.summary.totalFiles).toBe(1);
  });
});

describe('where a dropped assertion is reported', () => {
  it('on the code the test exercised, at the edit\'s first line there', async () => {
    expect((await weakened()).map((v) => [v.file, v.line])).toEqual([['src/price.ts', 3]]);
  });

  it('on a line the edit adds to the test file when no source of its name changed', async () => {
    const found = await weakened({ source: 'src/limits.ts', specAdds: true });
    expect(found.map((v) => [v.file, v.line])).toEqual([['src/price.spec.ts', 3]]);
  });

  it('on the test file where the assertion was, not on an unrelated changed file, when the edit only removes lines from the test', async () => {
    const found = await weakened({ source: 'src/limits.ts' });
    expect(found.map((v) => [v.file, v.line])).toEqual([['src/price.spec.ts', 3]]);
    expect(found[0].message).toBe('Weakened test: this edit removes the assertion `expect(price(2)).toBe(4);` in src/price.spec.ts:3, so the test no longer checks what it did.');
  });
});

/** A spec's vitest import line. */
const VITEST_IMPORT = "import { it, expect } from 'vitest';";
/** A spec of `shape` holding one assertion. */
const SHAPE_SPEC = [VITEST_IMPORT, SHAPE_TEST_OPENER, '  expect(shape(1)).toBe(1);', '});'];

describe('a test file the edit deletes', () => {
  /**
   * An edit deleting src/foo-shapes.spec.ts (no same-named source) and changing
   * unrelated src/limits.ts; with `renamedTo`, the same edit adds that spec,
   * holding the same assertion, as a new tracked file (a `git mv`). `body` is
   * the spec's text, before and after the move alike.
   */
  async function deletedSpec(renamedTo?: string, body: readonly string[] = SHAPE_SPEC): Promise<Violation[]> {
    const dir = workspace('ca-weak-del-', {
      'package.json': '{"name":"wd","type":"module"}\n',
      'src/limits.ts': '/** d */\nexport const LIMIT = 3;\n',
      ...(renamedTo ? { [renamedTo]: `${body.join('\n')}\n` } : {}),
    });
    const diff = [
      'diff --git a/src/limits.ts b/src/limits.ts', '--- a/src/limits.ts', '+++ b/src/limits.ts', LINE_2_HUNK, '-export const LIMIT = 2;', '+export const LIMIT = 3;',
      ...deletionHunk('src/foo-shapes.spec.ts', body),
      ...(renamedTo ? [
        `diff --git a/${renamedTo} b/${renamedTo}`, 'new file mode 100644', '--- /dev/null', `+++ b/${renamedTo}`, `@@ -0,0 +1,${body.length} @@`,
        ...body.map((l) => `+${l}`),
      ] : []),
      '',
    ].join('\n');
    stubEdit(dir, diff);
    return weakenedFindings(dir, 'src/limits.ts');
  }

  it('reports the deleted file at its first assertion\'s old line, never on another edited file', async () => {
    const found = await deletedSpec();
    expect(found.map((v) => [v.file, v.line])).toEqual([['src/foo-shapes.spec.ts', 3]]);
    expect(found[0].message).toBe('Weakened test: this edit deletes src/foo-shapes.spec.ts, removing the assertion `expect(shape(1)).toBe(1);` at line 3, while the code under test stays, so nothing checks it.');
    expect(found[0].suggestion).toMatch(/^Keep the test file, or delete the code it tests in this same edit/);
  });

  it('reports a deleted file once, counting its assertions, not once per assertion', async () => {
    const many = [VITEST_IMPORT, SHAPE_TEST_OPENER, '  expect(shape(1)).toBe(1);', '  expect(shape(2)).toBe(2);', '  expect(shape(3)).toBe(3);', '});'];
    const found = await deletedSpec(undefined, many);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('removing 3 assertions, the first `expect(shape(1)).toBe(1);` at line 3');
  });

  it('does not report a spec the edit moves to a new path with its assertions intact', async () => {
    expect(await deletedSpec('src/shapes/foo-shapes.spec.ts')).toEqual([]);
  });

  it('does not read a try the moved spec already held as one the edit wrapped it in', async () => {
    // The new path is staged, so git shows it as created (`--- /dev/null`), not untracked.
    const withTry = [VITEST_IMPORT, SHAPE_TEST_OPENER, '  try {', '    expect(shape(1)).toBe(1);', '  } catch {', '    // cleanup', '  }', '});'];
    expect(await deletedSpec('src/shapes/foo-shapes.spec.ts', withTry)).toEqual([]);
  });
});

describe('an assertion of code the edit deletes', () => {
  const LEGACY_ASSERTION = '  expect(legacyCheck(1)).toBe(false);';
  /**
   * An edit that changes src/price.ts and removes, from src/price.spec.ts, the
   * import of `legacyCheck` from ./legacy.js and the assertion calling it. With
   * `legacyDeleted`, the same edit deletes src/legacy.ts; without, it still
   * exists and still exports the function.
   */
  async function removedLegacyAssertion(legacyDeleted: boolean): Promise<Violation[]> {
    const dir = workspace('ca-weak-gone-', {
      'package.json': '{"name":"wg","type":"module"}\n',
      'src/price.ts': PRICE_SOURCE,
      'src/price.spec.ts': EMPTY_SPEC,
      'src/legacy.ts': legacyDeleted ? undefined : '/** l */\nexport function legacyCheck(n: number): boolean {\n  return n > 1;\n}\n',
    });
    const diff = [
      ...PRICE_HUNK,
      ...SPEC_HEADER,
      LINE_2_REMOVED, "-import { legacyCheck } from './legacy.js';", '@@ -4 +2,0 @@', `-${LEGACY_ASSERTION}`,
      ...(legacyDeleted ? deletionHunk('src/legacy.ts', ['/** l */', 'export function legacyCheck(n: number): boolean {', '  return n > 1;', '}']) : []),
      '',
    ].join('\n');
    stubEdit(dir, diff, legacyDeleted ? ['src/legacy.ts'] : []);
    return weakenedFindings(dir, 'src/price.ts');
  }

  it('does not report it when the same edit deletes the module the function came from', async () => {
    expect(await removedLegacyAssertion(true)).toEqual([]);
  });

  it('still reports it when the function\'s module still exists', async () => {
    const found = await removedLegacyAssertion(false);
    expect(found.map((v) => v.message.includes('expect(legacyCheck(1)).toBe(false);'))).toEqual([true]);
  });
});

describe('a removed test block that rendered a component the edit deletes', () => {
  const KEPT = [VITEST_IMPORT, "it('keeps', () => {", '  expect(1).toBe(1);', '});'];
  const MARK = ['/** m */', "export const Mark = (): string => 'tile';"];
  const MARK_IMPORT = "import { Mark } from './mark.js';";
  const TILE_OPENER = "it('tile', () => {";
  /**
   * An edit to src/badge.spec.ts that removes `import { Mark } from './mark.js'`
   * and a test whose assertion checks what `render(<Mark />)` on the line
   * above it built, so the assertion itself calls nothing imported. With
   * `markDeleted`, the same edit deletes src/mark.ts.
   */
  const MARK_SUITE = "describe('Mark', () => {";
  const MARK_HOOK = '  beforeEach(() => render(<Mark />));';
  const TILES_TEST = "  it('tiles', () => {";
  const EXPECT_M = "  expect(screen.getByText('m')).toBeTruthy();";
  const RENDER_MARK = '  render(<Mark />);';
  const OWN_UTILS = 'export const screen = { getByText: (t: string): string => t };\nexport const render = (x: unknown): unknown => x;\n';
  /** Project test-utils modules: some hand on testing-library, some are the project's own code. */
  const TEST_UTILS = {
    'reexport-star': "export * from '@testing-library/react';\n",
    'reexport-named': "import { render, screen } from '@testing-library/react';\nexport { render, screen };\n",
    'own-utils': OWN_UTILS,
    'reexport-aliased': "import { render as rtlRender, screen as rtlScreen } from '@testing-library/react';\nexport { rtlRender as render, rtlScreen as screen };\n",
    'under-tests': "export * from '@testing-library/react';\n",
    // A barrel that hands on one package name beside code of its own: its own `screen` is the subject.
    'mixed-barrel': `export { z } from 'zod';\n${OWN_UTILS}`,
    // testing-library whole, with its own `screen` over the package's.
    'star-own-override': `export * from '@testing-library/react';\n${OWN_UTILS}`,
    // testing-library whole, beside a helper of its own reached through a namespace import.
    'ns-support': "export * from '@testing-library/react';\nexport const buildCart = (n: number): number => n;\n",
    // testing-library whole, and a project module whole: `screen` may be either's.
    'local-star': "export * from '@testing-library/react';\nexport * from './money.js';\n",
    // A star through a tsconfig alias to project code hands on the project's own `screen`.
    'alias-star': "export * from '@app/helpers';\n",
  } as const;
  type Utils = keyof typeof TEST_UTILS;
  const utilsPath = (v: Utils): string => (v === 'under-tests' ? 'src/__tests__/test-utils.ts' : 'src/test-utils.ts');

  async function removedMarkTest(markDeleted: boolean, variant?: 'neighbour' | 'kept-call' | 'describe' | 'namespace' | 'two-suites' | 'shared-hook' | 'one-liner-first' | 'inner-lines' | 'each-after' | 'hook-comment' | 'block-one-liner' | 'import-equals' | Utils): Promise<Violation[]> {
    const utils = variant !== undefined && variant in TEST_UTILS ? TEST_UTILS[variant as Utils] : undefined;
    const kept = variant === 'kept-call' ? [KEPT[0], PRICE_IMPORT, ...KEPT.slice(1)]
      : variant === 'namespace' ? [KEPT[0], "import * as fmt from './price.js';", ...KEPT.slice(1)]
        // The test stays; only lines inside it go.
        : variant === 'inner-lines' ? [...KEPT, TILE_OPENER, '});']
        : variant === 'ns-support' ? [KEPT[0], "import * as h from './test-utils.js';", ...KEPT.slice(1)]
        : utils && variant !== 'ns-support' ? [KEPT[0], `import { render, screen } from './${utilsPath(variant as Utils).replace(/^src\//, '').replace(/\.ts$/, '.js')}';`, ...KEPT.slice(1)] : KEPT;
    const removedTest = variant === 'kept-call'
      ? [TILE_OPENER, RENDER_MARK, '  expect(price(2)).toBe(4);', '});']
      : variant === 'describe'
        ? [MARK_SUITE, MARK_HOOK, TILES_TEST, "    expect(screen.getByRole('img')).toHaveClass('tile');", '  });', '});']
        : variant === 'namespace'
          ? [TILE_OPENER, RENDER_MARK, '  expect(fmt.price(2)).toBe(4);', '});']
          : utils && variant !== 'ns-support'
            ? [TILE_OPENER, RENDER_MARK, EXPECT_M, '});']
          : variant === 'inner-lines'
            ? ['  const total = 2 + 2;', RENDER_MARK, EXPECT_M]
          : variant === 'hook-comment'
            ? [MARK_SUITE, MARK_HOOK, '  // works :)', TILES_TEST, "    expect(screen.getByRole('img')).toBeTruthy();", '  });', '});']
          : variant === 'block-one-liner'
            ? ["it('adds', () => { expect(total).toBe(4); });"]
          : variant === 'each-after'
            ? [TILE_OPENER, RENDER_MARK, EXPECT_M, '});', 'test.each`', '  a    | b', '  ${1} | ${2}', "`('adds', ({ a, b }) => {", '  expect(a + 1).toBe(b);', '});']
          : variant === 'ns-support'
            ? [TILE_OPENER, RENDER_MARK, '  expect(h.buildCart(1)).toBe(1);', '});']
          : variant === 'shared-hook'
            ? [MARK_SUITE, MARK_HOOK, TILES_TEST, "    expect(screen.getByRole('img')).toBeTruthy();", '  });',
              "  it('labels', () => {", "    expect(screen.getByText('m')).toBeTruthy();", '  });', '});']
          : variant === 'one-liner-first'
            ? ["it('adds', () => expect(total).toBe(4));", MARK_SUITE, '  beforeEach(() => {', '    render(<Mark />);', '  });',
              "  it('labels', () => {", "    expect(screen.getByText('m')).toBeTruthy();", '  });', '});']
          : variant === 'two-suites'
            ? [MARK_SUITE, MARK_HOOK, TILES_TEST, "    expect(screen.getByRole('img')).toHaveClass('tile');", '  });', '});',
              "describe('totals', () => {", "  it('adds', () => {", '    expect(total).toBe(4);', '  });', '});']
          : [TILE_OPENER, '  const view = render(<Mark />);', "  expect(view.firstChild).toHaveClass('tile');", '});'];
    // An import-equals line has no `from`; the default import after it must still be read on its own.
    const removedImports = variant === 'import-equals' ? ["import fs = require('fs');", "import Mark from './mark.js';"] : [MARK_IMPORT];
    const neighbour = variant === 'neighbour' ? ["it('totals', () => {", '  const total = 2 + 2;', '  expect(total).toBe(4);', '});'] : [];
    const dir = workspace('ca-weak-block-', {
      'package.json': '{"name":"wb","type":"module"}\n',
      'src/price.ts': PRICE_SOURCE,
      'src/badge.spec.ts': `${kept.join('\n')}\n`,
      ...(markDeleted ? {} : { 'src/mark.ts': `${MARK.join('\n')}\n` }),
      ...(utils ? { [utilsPath(variant as Utils)]: utils } : {}),
      ...(variant === 'alias-star' ? { 'tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"@app/*":["src/*"]}}}\n', 'src/helpers.ts': OWN_UTILS } : {}),
    });
    const diff = [
      ...PRICE_HUNK,
      'diff --git a/src/badge.spec.ts b/src/badge.spec.ts', '--- a/src/badge.spec.ts', '+++ b/src/badge.spec.ts',
      `@@ -2${removedImports.length > 1 ? `,${removedImports.length}` : ''} +1,0 @@`, ...removedImports.map((l) => `-${l}`),
      `@@ -${3 + removedImports.length},${removedTest.length + neighbour.length} +2,0 @@`, ...[...removedTest, ...neighbour].map((l) => `-${l}`),
      ...(markDeleted ? deletionHunk('src/mark.ts', MARK) : []),
      '',
    ].join('\n');
    stubEdit(dir, diff, markDeleted ? ['src/mark.ts'] : []);
    return weakenedFindings(dir, 'src/price.ts');
  }

  it('does not report the assertion when the same edit deletes the component', async () => {
    expect(await removedMarkTest(true)).toEqual([]);
  });

  it('still reports it when the component stays', async () => {
    expect(await removedMarkTest(false)).toHaveLength(1);
  });

  it('reads the setup a removed describe block gave every test in it', async () => {
    expect(await removedMarkTest(true, 'describe')).toEqual([]);
    expect(await removedMarkTest(false, 'describe')).toHaveLength(1);
  });

  it('still reports an assertion on a kept namespace import, though its test rendered the component', async () => {
    const found = await removedMarkTest(true, 'namespace');
    expect(found.map((v) => v.message.includes('expect(fmt.price(2)).toBe(4);'))).toEqual([true]);
  });

  it('does not take a project test-utils that re-exports a testing package for the subject', async () => {
    expect(await removedMarkTest(true, 'reexport-star')).toEqual([]);
    expect(await removedMarkTest(true, 'reexport-named')).toEqual([]);
    expect(await removedMarkTest(false, 'reexport-star')).toHaveLength(1);
  });

  it('reads an aliased re-export, and a test-utils under __tests__, as the harness', async () => {
    expect(await removedMarkTest(true, 'reexport-aliased')).toEqual([]);
    expect(await removedMarkTest(true, 'under-tests')).toEqual([]);
  });

  it('still takes a project helper module of its own making for the subject', async () => {
    expect(await removedMarkTest(true, 'own-utils')).toHaveLength(1);
  });

  it('still takes a module\'s own names for the subject when it also re-exports a package', async () => {
    expect(await removedMarkTest(true, 'mixed-barrel')).toHaveLength(1);
    expect(await removedMarkTest(true, 'star-own-override')).toHaveLength(1);
  });

  it('reads every removed line of a test that stays, not only up to the first balanced one', async () => {
    expect(await removedMarkTest(true, 'inner-lines')).toEqual([]);
    expect(await removedMarkTest(false, 'inner-lines')).toHaveLength(1);
  });

  it('reads a hook past a comment holding a bracket', async () => {
    expect(await removedMarkTest(true, 'hook-comment')).toEqual([]);
  });

  it('counts a removed one-line test with a block body as a removed assertion', async () => {
    const found = await removedMarkTest(false, 'block-one-liner');
    expect(found.map((v) => v.message.includes('expect(total).toBe(4)'))).toEqual([true]);
  });

  it('opens a test.each table test as a test of its own', async () => {
    const found = await removedMarkTest(true, 'each-after');
    expect(found.map((v) => v.message.includes('expect(a + 1).toBe(b);'))).toEqual([true]);
  });

  it('still takes a support module\'s own code for the subject through a namespace import, or behind a project star', async () => {
    expect(await removedMarkTest(true, 'ns-support')).toHaveLength(1);
    expect(await removedMarkTest(true, 'local-star')).toHaveLength(1);
    expect(await removedMarkTest(true, 'alias-star')).toHaveLength(1);
  });

  it('gives a describe block\'s beforeEach to every test in it, not only the first', async () => {
    const found = await removedMarkTest(true, 'shared-hook');
    expect(found).toEqual([]);
  });

  it('reads a suite\'s multi-line hook after a one-line test above it', async () => {
    const found = await removedMarkTest(true, 'one-liner-first');
    expect(found.map((v) => v.message.includes('expect(total).toBe(4)'))).toEqual([true]);
  });

  it('does not give one describe block\'s setup to the tests of the next', async () => {
    const found = await removedMarkTest(true, 'two-suites');
    expect(found.map((v) => v.message.includes('expect(total).toBe(4);'))).toEqual([true]);
  });

  it('reads the import after an import-equals line', async () => {
    expect(await removedMarkTest(true, 'import-equals')).toEqual([]);
  });

  it('still reports a neighbouring removed test that never used the component', async () => {
    const found = await removedMarkTest(true, 'neighbour');
    expect(found.map((v) => v.message.includes('expect(total).toBe(4);'))).toEqual([true]);
  });

  it('still reports an assertion that calls a kept import, though its test rendered the component', async () => {
    const found = await removedMarkTest(true, 'kept-call');
    expect(found.map((v) => v.message.includes('expect(price(2)).toBe(4);'))).toEqual([true]);
  });
});

describe('a removed test of a feature the edit removes from a component that stays', () => {
  const SECTION_BEFORE = ["import { menu } from './menu.js';", '/** s */', 'export const section = (): string => `tags ${menu()}`;'];
  const SECTION_AFTER = ['/** s */', "export const section = (): string => 'tags';"];
  const SPEC_KEPT = [VITEST_IMPORT, "import { section } from './section.js';", "it('lists', () => {", "  expect(section()).toContain('tags');", '});'];
  const SPEC_REMOVED = ["it('opens the menu', () => {", "  expect(section()).toContain('menu');", '});'];
  /**
   * An edit that removes the `opens the menu` test from src/section.spec.ts,
   * whose module src/section.ts stays. With `featureRemoved`, the same edit
   * deletes src/menu.ts and removes section.ts's import of it; without, it only
   * rewrites section.ts's body and keeps the import. With `wholeTest` false,
   * only the test's assertion goes; its `it` block stays.
   */
  async function removedMenuTest(featureRemoved: boolean, wholeTest = true, moved = false): Promise<Violation[]> {
    const after = moved ? ["import { menu } from './menus/menu.js';", ...SECTION_BEFORE.slice(1)] : featureRemoved ? SECTION_AFTER : ["import { menu } from './menu.js';", '/** s */', "export const section = (): string => `tags: ${menu()}`;"];
    const dir = workspace('ca-weak-feature-', {
      'package.json': '{"name":"wf","type":"module"}\n',
      'src/section.ts': `${after.join('\n')}\n`,
      'src/section.spec.ts': `${[...SPEC_KEPT, ...(wholeTest ? [] : [SPEC_REMOVED[0], SPEC_REMOVED[2]])].join('\n')}\n`,
      ...(featureRemoved ? {} : { 'src/menu.ts': "/** m */\nexport const menu = (): string => 'menu';\n" }),
    });
    const sectionHunk = moved ? ['@@ -1 +1 @@', `-${SECTION_BEFORE[0]}`, `+${after[0]}`] : featureRemoved
      ? [THREE_TO_TWO_HUNK, ...SECTION_BEFORE.map((l) => `-${l}`), ...SECTION_AFTER.map((l) => `+${l}`)]
      : [LINE_3_HUNK, `-${SECTION_BEFORE[2]}`, `+${after[2]}`];
    const diff = [
      'diff --git a/src/section.ts b/src/section.ts', '--- a/src/section.ts', '+++ b/src/section.ts', ...sectionHunk,
      'diff --git a/src/section.spec.ts b/src/section.spec.ts', '--- a/src/section.spec.ts', '+++ b/src/section.spec.ts',
      ...(wholeTest ? [`@@ -6,${SPEC_REMOVED.length} +5,0 @@`, ...SPEC_REMOVED.map((l) => `-${l}`)] : ['@@ -7 +6,0 @@', `-${SPEC_REMOVED[1]}`]),
      ...(featureRemoved ? deletionHunk('src/menu.ts', ['/** m */', "export const menu = (): string => 'menu';"]) : []),
      '',
    ].join('\n');
    stubEdit(dir, diff, featureRemoved ? ['src/menu.ts'] : []);
    return weakenedFindings(dir, 'src/section.ts');
  }

  it('does not report the removed test when the component drops its import of a file the edit deletes', async () => {
    expect(await removedMenuTest(true)).toEqual([]);
  });

  it('still reports it when the component keeps every import', async () => {
    expect(await removedMenuTest(false)).toHaveLength(1);
  });

  it('still reports an assertion removed from a test that stays, though the feature goes', async () => {
    expect(await removedMenuTest(true, false)).toHaveLength(1);
  });

  it('still reports the removed test when the component only moved its import', async () => {
    expect(await removedMenuTest(true, true, true)).toHaveLength(1);
  });

  /**
   * An edit that deletes src/rule-count.spec.ts (testing src/section.ts) and
   * removes `ruleUsage` from src/tag.ts and section.ts's import of it.
   */
  it('does not report a deleted test file when the component drops its import of an export the edit removes', async () => {
    const spec = [VITEST_IMPORT, "import { section } from './section.js';", "it('counts', () => {", "  expect(section()).toContain('2');", '});'];
    const sectionBefore = ["import { ruleUsage } from './tag.js';", '/** s */', 'export const section = (): string => `tags ${ruleUsage()}`;'];
    const tagBefore = ['/** u */', "export const ruleUsage = (): string => '2';", '/** l */', "export const label = (): string => 'l';"];
    const tagAfter = ['/** l */', "export const label = (): string => 'l';"];
    const dir = workspace('ca-weak-feature-export-', {
      'package.json': '{"name":"we","type":"module"}\n',
      'src/section.ts': `${SECTION_AFTER.join('\n')}\n`,
      'src/tag.ts': `${tagAfter.join('\n')}\n`,
    });
    const diff = [
      'diff --git a/src/section.ts b/src/section.ts', '--- a/src/section.ts', '+++ b/src/section.ts', THREE_TO_TWO_HUNK,
      ...sectionBefore.map((l) => `-${l}`), ...SECTION_AFTER.map((l) => `+${l}`),
      'diff --git a/src/tag.ts b/src/tag.ts', '--- a/src/tag.ts', '+++ b/src/tag.ts', '@@ -1,4 +1,2 @@',
      ...tagBefore.map((l) => `-${l}`), ...tagAfter.map((l) => `+${l}`),
      ...deletionHunk('src/rule-count.spec.ts', spec),
      '',
    ].join('\n');
    stubEdit(dir, diff, ['src/rule-count.spec.ts']);
    expect(await weakenedFindings(dir, 'src/section.ts', 'src/tag.ts')).toEqual([]);
  });
});

describe('a removed test that names nothing the edit dropped', () => {
  /**
   * An edit that deletes src/price-round.ts and inlines it into src/price.ts (dropping the
   * import), changes the tax rate, and removes `computes the price tax` from src/price.spec.ts.
   * The test checked the rate, not the rounding: dropping ./price-round is no excuse for removing
   * it. `price` is shared, but it names the module that stays, not what was dropped.
   */
  // `get` is shared by the dropped `getRounded` and the `getTax` the test calls: that names its subject, not the dropped feature.
  it.each([
    { helper: 'round2', file: 'price-round', fn: 'tax', title: 'computes the price tax' },
    { helper: 'getRounded', file: 'rounding', fn: 'getTax', title: 'applies the rate' },
    // The title names the dropped ./discount; `applyDiscount` being called is no reason to ignore it.
    { helper: 'discount', file: 'discount', fn: 'applyDiscount', title: 'applies the discount', excused: true },
    // A title opening with its subject's verb shares it with a dropped helper's: no name for the feature.
    { helper: 'getRounded', file: 'rounding', fn: 'getTax', title: 'gets the tax' },
    { helper: 'createId', file: 'ids', fn: 'createOrder', title: 'creates an order' },
  ])('reports a removed test of other behaviour of the module whose dependency the edit deleted ($helper)', async ({ helper, file, fn, title, excused }) => {
    const priceBefore = [`import { ${helper} } from './${file}.js';`, '/** t */', `export const ${fn} = (n: number): number => ${helper}(n * 0.2);`];
    const priceAfter = ['/** t */', `export const ${fn} = (n: number): number => Math.round(n * 25) / 100;`];
    const helperText = ['/** r */', `export const ${helper} = (n: number): number => Math.round(n * 100) / 100;`];
    const kept = [VITEST_IMPORT, `import { ${fn} } from './price.js';`, "it('is a number', () => {", `  expect(typeof ${fn}(1)).toBe('number');`, '});'];
    const removed = [`it('${title}', () => {`, `  expect(${fn}(10)).toBe(2);`, '});'];
    const dir = workspace('ca-weak-unnamed-', {
      'package.json': '{"name":"wu","type":"module"}\n',
      'src/price.ts': `${priceAfter.join('\n')}\n`,
      'src/price.spec.ts': `${kept.join('\n')}\n`,
    });
    const diff = [
      'diff --git a/src/price.ts b/src/price.ts', '--- a/src/price.ts', '+++ b/src/price.ts', THREE_TO_TWO_HUNK,
      ...priceBefore.map((l) => `-${l}`), ...priceAfter.map((l) => `+${l}`),
      ...SPEC_HEADER,
      `@@ -6,${removed.length} +5,0 @@`, ...removed.map((l) => `-${l}`),
      ...deletionHunk(`src/${file}.ts`, helperText),
      '',
    ].join('\n');
    stubEdit(dir, diff, [`src/${file}.ts`]);
    const found = await weakenedFindings(dir, 'src/price.ts');
    expect(found.map((v) => v.message)).toEqual(excused ? [] : [expect.stringContaining(`expect(${fn}(10)).toBe(2)`)]);
  });
});

describe('a deleted test of a workspace package', () => {
  /**
   * An edit in a monorepo that deletes packages/app/test/total.test.ts and its fixture, and
   * changes `total` in the workspace package @acme/pricing it imports. The fixture was the only
   * relative import, but the subject is a project package that still exists.
   */
  it.each([
    { layout: 'packages/* in package.json', root: { 'package.json': '{"name":"root","private":true,"workspaces":["packages/*"]}\n' }, at: 'packages/pricing' },
    { layout: 'packages/** two levels deep', root: { 'package.json': '{"name":"root","private":true,"workspaces":["packages/**"]}\n' }, at: 'packages/libs/pricing' },
    { layout: 'packages/*/* with an inner star', root: { 'package.json': '{"name":"root","private":true,"workspaces":["packages/*/*"]}\n' }, at: 'packages/libs/pricing' },
    { layout: "pnpm-workspace.yaml in flow style", root: { 'package.json': '{"name":"root","private":true}\n', 'pnpm-workspace.yaml': "packages: ['packages/*', 'libs/**']\n" }, at: 'libs/core/pricing' },
  ])('reports the deleted test though its only relative import was deleted with it ($layout)', async ({ root, at }) => {
    const test = [VITEST_IMPORT, "import { total } from '@acme/pricing';", "import { cart } from './fixtures/cart.js';", '', "it('totals the cart', () => {", '  expect(total(cart)).toBe(6);', '});'];
    const dir = workspace('ca-weak-workspace-', {
      ...root,
      'packages/app/package.json': '{"name":"@acme/app","type":"module","dependencies":{"@acme/pricing":"workspace:*"}}\n',
      'packages/app/src/app.ts': "/** a */\nexport const app = 1;\n",
      [`${at}/package.json`]: '{"name":"@acme/pricing","main":"src/index.ts","type":"module"}\n',
      [`${at}/src/index.ts`]: '/** t */\nexport function total(items: number[]): number {\n  return items.reduce((a, b) => a + b, 1);\n}\n',
    });
    const diff = [
      `diff --git a/${at}/src/index.ts b/${at}/src/index.ts`, `--- a/${at}/src/index.ts`, `+++ b/${at}/src/index.ts`,
      '@@ -3 +3 @@', '-  return items.reduce((a, b) => a + b, 0);', '+  return items.reduce((a, b) => a + b, 1);',
      ...deletionHunk('packages/app/test/total.test.ts', test),
      ...deletionHunk('packages/app/test/fixtures/cart.ts', ['export const cart = [1, 2, 3];']),
      '',
    ].join('\n');
    stubEdit(dir, diff, ['packages/app/test/total.test.ts', 'packages/app/test/fixtures/cart.ts']);
    const found = await weakenedFindings(dir, `${at}/src/index.ts`);
    expect(found.map((v) => v.message)).toEqual([expect.stringContaining('expect(total(cart)).toBe(6)')]);
  });
});

describe('an assertion of a function the edit removes from a module that stays', () => {
  const LEGACY_ASSERTION = '  expect(legacyCheck(1)).toBe(false);';
  const BEFORE = ['/** l */', 'export function legacyCheck(n: number): boolean {', '  return n > 1;', '}'];
  /**
   * An edit that removes, from src/price.spec.ts, the import of `legacyCheck`
   * from ./legacy.js and the assertion calling it, and changes src/legacy.ts,
   * which stays. With `exportRemoved`, the edit removes `legacyCheck` from it
   * (it now exports only `current`); without, it renames the parameter and
   * `legacyCheck` is still exported; with 'renamed', `legacyCheck` is still
   * exported, as `export { check as legacyCheck }`; given lines, the module becomes those.
   * `changed` audits both edited sources. The
   * import is written as `specifier`; a non-relative one is a tsconfig `paths`
   * alias (`@/*` → `./src/*`).
   */
  async function editedLegacyModule(exportRemoved: boolean | 'renamed' | string[], specifier = './legacy.js'): Promise<Violation[]> {
    const after = Array.isArray(exportRemoved) ? exportRemoved : exportRemoved === 'renamed'
      ? ['/** l */', 'function check(value: number): boolean {', '  return value > 1;', '}', 'export { check as legacyCheck };']
      : exportRemoved
        ? ['/** c */', 'export function current(n: number): boolean {', '  return n > 2;', '}']
        : ['/** l */', 'export function legacyCheck(value: number): boolean {', '  return value > 1;', '}'];
    const dir = workspace('ca-weak-export-', {
      'package.json': '{"name":"we","type":"module"}\n',
      'src/price.ts': PRICE_SOURCE,
      'src/price.spec.ts': EMPTY_SPEC,
      'src/legacy.ts': `${after.join('\n')}\n`,
      ...(specifier.startsWith('.') ? {} : { 'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}\n' }),
    });
    const diff = [
      ...PRICE_HUNK,
      ...SPEC_HEADER,
      LINE_2_REMOVED, `-import { legacyCheck } from '${specifier}';`, '@@ -4 +2,0 @@', `-${LEGACY_ASSERTION}`,
      'diff --git a/src/legacy.ts b/src/legacy.ts', '--- a/src/legacy.ts', '+++ b/src/legacy.ts', `@@ -1,4 +1,${after.length} @@`,
      ...BEFORE.map((l) => `-${l}`), ...after.map((l) => `+${l}`),
      '',
    ].join('\n');
    stubEdit(dir, diff);
    return weakenedFindings(dir, 'src/price.ts', 'src/legacy.ts');
  }

  it('does not report it: the module no longer exports what the assertion called', async () => {
    expect(await editedLegacyModule(true)).toEqual([]);
  });

  it('still reports it when the edited module still exports the function', async () => {
    const found = await editedLegacyModule(false);
    expect(found.map((v) => v.message.includes('expect(legacyCheck(1)).toBe(false);'))).toEqual([true]);
  });

  it('still reports it when the module still exports the function under a clause rename', async () => {
    expect(await editedLegacyModule('renamed')).toHaveLength(1);
  });

  // Shapes whose exported names an export fact once missed (or misnamed), beside a default nothing names.
  it.each([
    ['a declare function', ['/** l */', 'export declare function legacyCheck(value: number): boolean;', 'export default 42;']],
    ['a destructured export', ['/** l */', 'const impl = { legacyCheck: (v: number): boolean => v > 1 };', 'export const { legacyCheck } = impl;', 'export default impl;']],
    ['a second declarator', ['/** l */', 'export const other = 1, legacyCheck = (v: number): boolean => v > 1;', 'export default 42;']],
  ])('still reports it when the module still exports the function as %s', async (_label, after: string[]) => {
    expect(await editedLegacyModule(after)).toHaveLength(1);
  });

  it('follows a tsconfig paths alias to the module: no report when it no longer exports the name, a report when it still does', async () => {
    expect(await editedLegacyModule(true, '@/legacy')).toEqual([]);
    expect(await editedLegacyModule(false, '@/legacy')).toHaveLength(1);
  });
});

describe('a deleted test file whose function the edit removes from a module that stays', () => {
  /**
   * An edit that deletes tests/tag-rule.spec.ts (which imports `expect` from
   * vitest and `ruleUsage` through the tsconfig alias `@/lib/tag`) and changes
   * src/lib/tag.ts. With `exportRemoved`, the module no longer exports
   * `ruleUsage`; without, it still does.
   */
  async function deletedAliasSpec(exportRemoved: boolean): Promise<Violation[]> {
    const spec = [VITEST_IMPORT, "import { ruleUsage } from '@/lib/tag';", "it('counts', () => {", '  expect(ruleUsage(2)).toBe(2);', '});'];
    const before = ['/** u */', 'export const ruleUsage = (n: number): number => n;'];
    const after = exportRemoved ? ['/** l */', 'export const ruleLabel = (n: number): string => String(n);'] : ['/** u */', 'export const ruleUsage = (count: number): number => count;'];
    const dir = workspace('ca-weak-del-alias-', {
      'package.json': '{"name":"wa","type":"module"}\n',
      'tsconfig.json': '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}\n',
      'src/lib/tag.ts': `${after.join('\n')}\n`,
    });
    const diff = [
      ...deletionHunk('tests/tag-rule.spec.ts', spec),
      'diff --git a/src/lib/tag.ts b/src/lib/tag.ts', '--- a/src/lib/tag.ts', '+++ b/src/lib/tag.ts', '@@ -1,2 +1,2 @@',
      ...before.map((l) => `-${l}`), ...after.map((l) => `+${l}`),
      '',
    ].join('\n');
    stubEdit(dir, diff, ['tests/tag-rule.spec.ts']);
    return weakenedFindings(dir, 'src/lib/tag.ts');
  }

  it('does not report it: the function it asserted on is gone, though its vitest import is removed too', async () => {
    expect(await deletedAliasSpec(true)).toEqual([]);
  });

  it('reports it when the module still exports the function', async () => {
    expect(await deletedAliasSpec(false)).toHaveLength(1);
  });
});

describe('a deleted test file whose subject the edit also deletes', () => {
  const SPEC_LINES = [
    VITEST_IMPORT,
    "import { Legacy } from './legacy.js';",
    "it('l', () => {",
    '  const result = new Legacy().check(2);',
    '  expect(result).toBe(true);',
    '});',
  ];
  const LEGACY_CLASS = ['/** l */', 'export class Legacy {', '  check(n: number): boolean {', '    return n > 1;', '  }', '}'];
  /**
   * An edit that changes src/price.ts and deletes src/legacy.spec.ts, a
   * class-based spec: it builds `new Legacy()` and asserts on the result, so no
   * assertion calls the imported name. With `legacyDeleted`, the same edit
   * deletes src/legacy.ts, the file the spec is named after and imports.
   */
  function deletedClassSpec(legacyDeleted: boolean): Promise<Violation[]> {
    return deletedTestAndSubject('ca-weak-subject-', {
      files: { 'package.json': '{"name":"ws","type":"module"}\n', 'src/price.ts': PRICE_SOURCE },
      changed: 'src/price.ts', changedHunk: PRICE_HUNK,
      test: { path: 'src/legacy.spec.ts', lines: SPEC_LINES },
      subject: { path: 'src/legacy.ts', lines: LEGACY_CLASS },
      subjectDeleted: legacyDeleted,
    });
  }

  it('does not report its assertions when the same edit deletes the file it is named after', async () => {
    expect(await deletedClassSpec(true)).toEqual([]);
  });

  it('still reports them when that file stays', async () => {
    const found = await deletedClassSpec(false);
    expect(found.map((v) => v.message.includes('expect(result).toBe(true);'))).toEqual([true]);
  });

  /**
   * The same edit, but the deleted spec is src/month-view.spec.ts, named after
   * nothing the edit deletes. With `alsoImportsPrice`, it also reaches
   * src/price.ts, a project module that stays: imported on one line,
   * `'wrapped'` over several, or `'mocked'` with vi.mock.
   */
  function deletedOtherNamedSpec(alsoImportsPrice: boolean | 'wrapped' | 'mocked', tsconfig?: string): Promise<Violation[]> {
    const reachPrice = alsoImportsPrice === 'wrapped' ? ['import {', '  price,', "} from './price.js';"]
      : alsoImportsPrice === 'mocked' ? ["vi.mock('./price.js');"]
        : alsoImportsPrice ? [PRICE_IMPORT] : [];
    // With another module reached (or a tsconfig to read), the assertion names
    // nothing imported, so only the whole-file question (is every project module
    // it reaches deleted?) decides.
    const lines = reachPrice.length === 0 && !tsconfig ? SPEC_LINES : [SPEC_LINES[0], ...reachPrice, SPEC_LINES[1], "it('l', () => {", '  expect(ready).toBe(true);', '});'];
    return deletedTestAndSubject('ca-weak-subject-named-', {
      files: { 'package.json': '{"name":"ws","type":"module"}\n', 'src/price.ts': PRICE_SOURCE, ...(tsconfig ? { 'tsconfig.json': tsconfig } : {}) },
      changed: 'src/price.ts', changedHunk: PRICE_HUNK,
      test: { path: 'src/month-view.spec.ts', lines },
      subject: { path: 'src/legacy.ts', lines: LEGACY_CLASS },
      subjectDeleted: true,
    });
  }

  it('does not report a spec named after something else when every project module it imports is deleted', async () => {
    expect(await deletedOtherNamedSpec(false)).toEqual([]);
  });

  it('still reports it when it also imports a project module that stays', async () => {
    expect(await deletedOtherNamedSpec(true)).toHaveLength(1);
  });

  it('does not count every package as project code under a catch-all "*" path', async () => {
    expect(await deletedOtherNamedSpec(false, '{"compilerOptions":{"baseUrl":".","paths":{"*":["src/*"]}}}\n')).toEqual([]);
  });

  it('sees a surviving module imported over several lines, or only mocked', async () => {
    expect(await deletedOtherNamedSpec('wrapped')).toHaveLength(1);
    expect(await deletedOtherNamedSpec('mocked')).toHaveLength(1);
  });
});

describe('a deleted Go test file whose subject beside it the edit also deletes', () => {
  // A Go test shares its subject's package directory and imports nothing of it.
  const TEST_LINES = [
    'package handler',
    '',
    GO_IMPORT_TESTING,
    '',
    'func TestStatus(t *testing.T) {',
    '\tif got := NewRotation().Status(); got != "idle" {',
    '\t\tt.Fatalf("status = %q, want idle", got)',
    '\t}',
    '}',
  ];
  const SUBJECT = ['package handler', '', '// Rotation rotates keys.', 'type Rotation struct{}', '', '// NewRotation makes a Rotation.',
    'func NewRotation() *Rotation { return &Rotation{} }', '', '// Status reports the state.', 'func (r *Rotation) Status() string { return "idle" }'];
  const OTHER = 'package handler\n\n// Ping answers.\nfunc Ping() string { return "pong" }\n';
  const OTHER_HUNK = ['diff --git a/internal/handler/ping.go b/internal/handler/ping.go', '--- a/internal/handler/ping.go', '+++ b/internal/handler/ping.go',
    LINE_4_HUNK, '-func Ping() string { return "pong!" }', '+func Ping() string { return "pong" }'];

  /** An edit that changes ping.go and deletes crypto_test.go; with `subjectDeleted`, also crypto.go beside it. */
  function deletedGoTest(subjectDeleted: boolean): Promise<Violation[]> {
    return deletedTestAndSubject('ca-weak-go-subject-', {
      files: { 'go.mod': SVC_GO_MOD, 'internal/handler/ping.go': OTHER },
      changed: 'internal/handler/ping.go', changedHunk: OTHER_HUNK,
      test: { path: 'internal/handler/crypto_test.go', lines: TEST_LINES },
      subject: { path: 'internal/handler/crypto.go', lines: SUBJECT },
      subjectDeleted,
    });
  }

  it('does not report its assertions when the same edit deletes the file beside it of its name', async () => {
    expect(await deletedGoTest(true)).toEqual([]);
  });

  it('still reports them when that file stays', async () => {
    const found = await deletedGoTest(false);
    expect(found.map((v) => v.message.includes('t.Fatalf("status = %q, want idle", got)'))).toEqual([true]);
  });
});

describe('an end-to-end test block removed with the endpoint it requests', () => {
  // An end-to-end test reaches its subject by URL, not import: the handler a
  // file router serves at that URL is its subject.
  const ROUTE = 'src/pages/api/builds/[id]/like.ts';
  const HANDLER = ['/** Likes a build. */', 'export async function POST(): Promise<Response> {', '  return new Response(\'{"likes":1}\');', '}'];
  /** The spec before the edit; the `likes a build` block (lines 3-7) is removed, requesting `extra` too when given. */
  const specBefore = (extra?: string): string[] => [
    "import { expect, test } from '@playwright/test';",
    "const ID = 'b1';",
    "test('likes a build', async ({ page }) => {",
    `  const res = await page.request.post(\`/api/builds/\${ID}/like\`)${extra ? `; await page.request.get('${extra}')` : ''};`,
    '  expect((await res.json()).likes).toBe(1);',
    '  expect((await res.json()).liked).toBe(true);',
    '});',
    "test('lists builds', async ({ page }) => {",
    "  const res = await page.request.get('/api/builds');",
    '  expect(res.ok()).toBe(true);',
    '});',
  ];

  /**
   * An edit that removes the spec's `likes a build` block and, unless `testOnly`,
   * changes a page; with `routeDeleted`, also deletes the handler it posts to.
   */
  async function removedBlock(routeDeleted: boolean, extra?: string, testOnly = false): Promise<Violation[]> {
    const before = specBefore(extra);
    const dir = workspace('ca-weak-route-', {
      'tests/e2e/builds.spec.ts': `${[...before.slice(0, 2), ...before.slice(7)].join('\n')}\n`,
      [ROUTE]: routeDeleted ? undefined : `${HANDLER.join('\n')}\n`,
      // Unless only the test changes, the edit also changes the page that showed likes, as the real one did.
      'src/components/build.ts': '/** The build card title. */\nexport const title = (name: string): string => name;\n',
    });
    const diff = [
      ...(testOnly ? [] : ['diff --git a/src/components/build.ts b/src/components/build.ts', '--- a/src/components/build.ts', '+++ b/src/components/build.ts',
        '@@ -2 +2 @@', '-export const title = (name: string): string => `${name} (likes)`;', '+export const title = (name: string): string => name;']),
      'diff --git a/tests/e2e/builds.spec.ts b/tests/e2e/builds.spec.ts', '--- a/tests/e2e/builds.spec.ts', '+++ b/tests/e2e/builds.spec.ts',
      '@@ -3,5 +2,0 @@', ...before.slice(2, 7).map((l) => `-${l}`),
      ...(routeDeleted ? deletionHunk(ROUTE, HANDLER) : []),
      '',
    ].join('\n');
    stubEdit(dir, diff, routeDeleted ? [ROUTE] : []);
    return weakenedFindings(dir, testOnly ? 'tests/e2e/builds.spec.ts' : 'src/components/build.ts');
  }

  it('does not report its assertions when the edit deletes the handler served at the URL it requests', async () => {
    expect(await removedBlock(true)).toEqual([]);
  });

  it('still reports them when the handler stays', async () => {
    const found = await removedBlock(false);
    expect(found.map((v) => v.message.includes('.likes).toBe(1)') || v.message.includes('.liked).toBe(true)'))).toEqual([true, true]);
  });

  it('still reports them when the block also requests an endpoint that stays', async () => {
    expect(await removedBlock(true, '/api/builds')).toHaveLength(2);
  });

  it('reports them on the test file, where they were, when the edit only removes lines from it', async () => {
    const found = await removedBlock(false, undefined, true);
    expect(found.map((v) => [v.file, v.line])).toEqual([['tests/e2e/builds.spec.ts', 3], ['tests/e2e/builds.spec.ts', 3]]);
  });

  it('still reports them when the edit moves the handler to a file that serves the same URL', async () => {
    const before = specBefore();
    const MOVED = 'src/pages/api/builds/[id]/like/index.ts';
    const dir = workspace('ca-weak-route-moved-', {
      'tests/e2e/builds.spec.ts': `${[...before.slice(0, 2), ...before.slice(7)].join('\n')}\n`,
      [MOVED]: `${HANDLER.join('\n')}\n`,
    });
    const diff = [
      'diff --git a/tests/e2e/builds.spec.ts b/tests/e2e/builds.spec.ts', '--- a/tests/e2e/builds.spec.ts', '+++ b/tests/e2e/builds.spec.ts',
      '@@ -3,5 +2,0 @@', ...before.slice(2, 7).map((l) => `-${l}`),
      ...deletionHunk(ROUTE, HANDLER),
      `diff --git a/${MOVED} b/${MOVED}`, 'new file mode 100644', '--- /dev/null', `+++ b/${MOVED}`, `@@ -0,0 +1,${HANDLER.length} @@`, ...HANDLER.map((l) => `+${l}`),
      '',
    ].join('\n');
    stubEdit(dir, diff, [ROUTE]);
    expect(await weakenedFindings(dir, MOVED)).toHaveLength(2);
  });
});

describe('an inline assertion replaced by a call to a test helper', () => {
  // A race check rewritten as a call to a package test helper, as the real edit did.
  const HELPER_ASSERTS = [
    '\tt.Helper()',
    '\tselect {',
    '\tcase o := <-done:',
    '\t\tt.Fatalf("finished early (%+v)", o)',
    '\tcase <-time.After(time.Second):',
    '\t}',
  ];
  const HELPER_WAITS = ['\tt.Helper()', '\t<-time.After(time.Second)', '\t_ = done'];
  const INLINE = [
    '\tselect {',
    '\tcase res := <-done:',
    '\t\tt.Fatalf("insert finished early (%v)", res)',
    '\tcase <-time.After(300 * time.Millisecond):',
    '\t}',
  ];

  /**
   * An edit that changes the store and swaps the test's inline check for
   * `awaitDone(t, done)`, whose helper body is `helper`, declared in `helperDir`
   * (the store package by default).
   */
  async function swappedForHelper(helper: readonly string[], helperDir = 'store'): Promise<Violation[]> {
    const dir = workspace('ca-weak-helper-', {
      'go.mod': SVC_GO_MOD,
      'store/insert.go': 'package store\n\n// Insert stores a row.\nfunc Insert() error { return nil }\n',
      [`${helperDir}/helpers_test.go`]: [`package ${helperDir}`, '', 'import (', '\t"testing"', '\t"time"', ')', '',
        'func awaitDone[T any](t *testing.T, done <-chan T) {', ...helper, '}', ''].join('\n'),
      'store/race_test.go': [STORE_PACKAGE, '', GO_IMPORT_TESTING, '', 'func TestInsertWaits(t *testing.T) {',
        '\tdone := make(chan error, 1)', '\tgo func() { done <- Insert() }()', '\tawaitDone(t, done)', '}', ''].join('\n'),
      // A helper elsewhere is in view when the edit also touches a test of its package.
      ...(helperDir === 'store' ? {} : { [`${helperDir}/touch_test.go`]: `package ${helperDir}\n\nimport "testing"\n\nfunc TestTouch(t *testing.T) {\n\tt.Log("touched")\n}\n` }),
    });
    const diff = [
      'diff --git a/store/insert.go b/store/insert.go', '--- a/store/insert.go', '+++ b/store/insert.go',
      LINE_4_HUNK, '-func Insert() error { return Write() }', '+func Insert() error { return nil }',
      'diff --git a/store/race_test.go b/store/race_test.go', '--- a/store/race_test.go', '+++ b/store/race_test.go',
      '@@ -8,5 +8 @@', ...INLINE.map((l) => `-${l}`), '+\tawaitDone(t, done)',
      ...(helperDir === 'store' ? [] : [`diff --git a/${helperDir}/touch_test.go b/${helperDir}/touch_test.go`, `--- a/${helperDir}/touch_test.go`,
        `+++ b/${helperDir}/touch_test.go`, '@@ -5,0 +6 @@', '+\tt.Log("touched")']),
      '',
    ].join('\n');
    stubEdit(dir, diff);
    return weakenedFindings(dir, 'store/insert.go');
  }

  it('does not report the inline check when the helper it now calls asserts on the value it is passed', async () => {
    expect(await swappedForHelper(HELPER_ASSERTS)).toEqual([]);
  });

  it('still reports it when the helper asserts nothing', async () => {
    const found = await swappedForHelper(HELPER_WAITS);
    expect(found.map((v) => v.message.includes('insert finished early'))).toEqual([true]);
  });

  it('still reports it when the asserting helper of that name is declared in another package', async () => {
    const found = await swappedForHelper(HELPER_ASSERTS, 'cache');
    expect(found.map((v) => v.message.includes('insert finished early'))).toEqual([true]);
  });

  it('still reports a value check replaced by a fetch helper that asserts only on its own error', async () => {
    const dir = workspace('ca-weak-mustget-', {
      'go.mod': SVC_GO_MOD,
      'store/get.go': 'package store\n\n// Get loads a user.\nfunc Get(id string) (User, error) { return User{Name: id}, nil }\n\n// User is a stored user.\ntype User struct{ Name string }\n',
      'store/helpers_test.go': [STORE_PACKAGE, '', GO_IMPORT_TESTING, '',
        'func mustGet(t *testing.T, store func(string) (User, error), id string) User {', '\tu, err := store(id)', '\tif err != nil {', '\t\tt.Fatal(err)', '\t}', '\treturn u', '}', ''].join('\n'),
      'store/get_test.go': [STORE_PACKAGE, '', GO_IMPORT_TESTING, '', 'func TestGet(t *testing.T) {', '\tu := mustGet(t, Get, "bob")', '\t_ = u', '}', ''].join('\n'),
    });
    const diff = [
      'diff --git a/store/get.go b/store/get.go', '--- a/store/get.go', '+++ b/store/get.go',
      LINE_4_HUNK, '-func Get(id string) (User, error) { return User{Name: "x"}, nil }', '+func Get(id string) (User, error) { return User{Name: id}, nil }',
      'diff --git a/store/get_test.go b/store/get_test.go', '--- a/store/get_test.go', '+++ b/store/get_test.go',
      '@@ -6,7 +6 @@', '-\tu, err := Get("bob")', '-\tif err != nil {', '-\t\tt.Fatal(err)', '-\t}', '-\tif u.Name != "bob" {', '-\t\tt.Fatalf("name = %q", u.Name)', '-\t}',
      '+\tu := mustGet(t, Get, "bob")',
      '',
    ].join('\n');
    stubEdit(dir, diff);
    const found = await weakenedFindings(dir, 'store/get.go');
    expect(found.some((v) => v.message.includes('name = %q'))).toBe(true);
  });
});

describe('a test file the edit only removes lines from, holding older findings', () => {
  it('raises the dropped assertion, and none of the findings other rules would raise on lines it left alone', async () => {
    const kept = ['// TODO: cover the refund path', PRICE_IMPORT, '', "it('prices', () => {",
      '  // @ts-ignore legacy fixture', '  const n: number = price(2 as any);', '  expect(n).toBe(4);', '});'];
    const dir = workspace('ca-weak-older-', { 'src/price.spec.ts': `${kept.join('\n')}\n`, 'src/price.ts': '/** Doubles. */\nexport const price = (n: number): number => n * 2;\n' });
    stubEdit(dir, [...SPEC_HEADER,
      '@@ -8,0 +7 @@', '-  expect(price(3)).toBe(6);', ''].join('\n'));
    const result = await runAudit({ projectRoot: dir, scope: [join(dir, 'src/price.spec.ts')] } as never);
    const onEdit = violationsOf(result).filter((v) => v.file.endsWith('price.spec.ts')).map((v) => v.rule);
    expect(onEdit).toContain('weakened-test');
    expect(onEdit.filter((r) => ['silenced-check', 'type-escape', 'work-marker'].includes(r))).toEqual([]);
  });
});
