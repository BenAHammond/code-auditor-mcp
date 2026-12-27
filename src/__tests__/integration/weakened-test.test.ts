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
import { join } from 'node:path';
import { fakeGit, resetGit } from '../../../test/hermetic/git.js';
import { runAudit } from '../../auditRunner.js';
import type { AuditResult } from '../../types.js';
import { findingsOf } from '../../../test/hermetic/audit.js';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';
import { allViolations } from '../../types.js';

type Violation = { rule?: string; file: string; line: number; message: string };
const violationsOf = (result: { analyzerResults?: Record<string, { violations?: Violation[] }> }): Violation[] =>
  allViolations(result);

const ASSERTION = '  expect(price(2)).toBe(4);';
/** What the canned `git rev-parse --verify` answers. */
const FAKE_HEAD = '0123456789abcdef0123456789abcdef01234567\n';
/** src/price.ts after the edit. */
const PRICE_SOURCE = '/** p */\nexport function price(n: number): number {\n  return n * 2;\n}\n';
/** src/price.spec.ts after an edit that removes its only assertion. */
const EMPTY_SPEC = "import { it } from 'vitest';\nit('p', () => {\n});\n";
/** The diff header of src/price.spec.ts. */
const SPEC_HEADER = ['diff --git a/src/price.spec.ts b/src/price.spec.ts', '--- a/src/price.spec.ts', '+++ b/src/price.spec.ts'];
/** A hunk header for an edit that replaces line 2. */
const LINE_2_HUNK = '@@ -2 +2 @@';
/** The edit's change to src/price.ts (line 3). */
const PRICE_HUNK = ['diff --git a/src/price.ts b/src/price.ts', '--- a/src/price.ts', '+++ b/src/price.ts', '@@ -3 +3 @@', '-  return n + n;', '+  return n * 2;'];
const dirs: string[] = [];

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
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-weak-move-')));
  dirs.push(dir);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"name":"wm","type":"module"}\n');
  writeFileSync(join(dir, 'src/price.ts'), PRICE_SOURCE);
  writeFileSync(join(dir, 'src/price.spec.ts'), specAdds
    ? "import { it } from 'vitest';\nit('p', () => {\n  const unused = 1;\n});\n"
    : EMPTY_SPEC);
  if (source !== 'src/price.ts') writeFileSync(join(dir, source), '/** d */\nexport const LIMIT = 3;\n');
  if (moveTo) writeFileSync(join(dir, moveTo), `import { it, expect } from 'vitest';\nimport { price } from './price.js';\nit('p', () => {\n${ASSERTION}\n});\n`);
  if (unreadable) mkdirSync(join(dir, unreadable), { recursive: true });
  const unreadableHunk = unreadable
    ? [`diff --git a/${unreadable} b/${unreadable}`, `--- a/${unreadable}`, `+++ b/${unreadable}`, LINE_2_HUNK, '-  expect(a).toBe(1);', '+  expect(a).toBe(2);']
    : [];
  const diff = [
    ...(source === 'src/price.ts'
      ? PRICE_HUNK
      : [`diff --git a/${source} b/${source}`, `--- a/${source}`, `+++ b/${source}`, LINE_2_HUNK, '-export const LIMIT = 2;', '+export const LIMIT = 3;']),
    ...SPEC_HEADER, ...(specAdds ? ['@@ -3 +3 @@', `-${ASSERTION}`, '+  const unused = 1;'] : ['@@ -3 +2,0 @@', `-${ASSERTION}`]),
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
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-weak-nogit-')));
    dirs.push(dir);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src/price.ts'), PRICE_SOURCE);
    writeFileSync(join(dir, 'src/price.spec.ts'), EMPTY_SPEC);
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

  it('without claiming an unrelated changed file\'s edit weakened it', async () => {
    const found = await weakened({ source: 'src/limits.ts' });
    expect(found.map((v) => [v.file, v.line])).toEqual([['src/limits.ts', 2]]);
    expect(found[0].message).toBe('Weakened test: this edit removes the assertion `expect(price(2)).toBe(4);` in src/price.spec.ts:3, so the test no longer checks what it did.');
  });
});

/** A spec's vitest import line. */
const VITEST_IMPORT = "import { it, expect } from 'vitest';";
/** A spec of `shape` holding one assertion. */
const SHAPE_SPEC = [VITEST_IMPORT, "it('shape', () => {", '  expect(shape(1)).toBe(1);', '});'];

describe('a test file the edit deletes', () => {
  /**
   * An edit deleting src/foo-shapes.spec.ts (no same-named source) and changing
   * unrelated src/limits.ts; with `renamedTo`, the same edit adds that spec,
   * holding the same assertion, as a new tracked file (a `git mv`). `body` is
   * the spec's text, before and after the move alike.
   */
  async function deletedSpec(renamedTo?: string, body: readonly string[] = SHAPE_SPEC): Promise<Violation[]> {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-weak-del-')));
    dirs.push(dir);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"wd","type":"module"}\n');
    writeFileSync(join(dir, 'src/limits.ts'), '/** d */\nexport const LIMIT = 3;\n');
    const diff = [
      'diff --git a/src/limits.ts b/src/limits.ts', '--- a/src/limits.ts', '+++ b/src/limits.ts', LINE_2_HUNK, '-export const LIMIT = 2;', '+export const LIMIT = 3;',
      ...deletionHunk('src/foo-shapes.spec.ts', body),
      ...(renamedTo ? [
        `diff --git a/${renamedTo} b/${renamedTo}`, 'new file mode 100644', '--- /dev/null', `+++ b/${renamedTo}`, `@@ -0,0 +1,${body.length} @@`,
        ...body.map((l) => `+${l}`),
      ] : []),
      '',
    ].join('\n');
    if (renamedTo) {
      mkdirSync(join(dir, renamedTo, '..'), { recursive: true });
      writeFileSync(join(dir, renamedTo), `${body.join('\n')}\n`);
    }
    stubEdit(dir, diff);
    const result = await runAudit({ projectRoot: dir, scope: [join(dir, 'src/limits.ts')] } as never);
    return violationsOf(result).filter((v) => v.rule === 'weakened-test').map((v) => ({ ...v, file: v.file.replace(`${dir}/`, '') }));
  }

  it('reports each assertion on the deleted file at its old line, never on another edited file', async () => {
    const found = await deletedSpec();
    expect(found.map((v) => [v.file, v.line])).toEqual([['src/foo-shapes.spec.ts', 3]]);
    expect(found[0].message).toBe('Weakened test: this edit deletes src/foo-shapes.spec.ts, removing the assertion `expect(shape(1)).toBe(1);` it held at line 3, so nothing checks what it did.');
  });

  it('does not report a spec the edit moves to a new path with its assertions intact', async () => {
    expect(await deletedSpec('src/shapes/foo-shapes.spec.ts')).toEqual([]);
  });

  it('does not read a try the moved spec already held as one the edit wrapped it in', async () => {
    // The new path is staged, so git shows it as created (`--- /dev/null`), not untracked.
    const withTry = [VITEST_IMPORT, "it('shape', () => {", '  try {', '    expect(shape(1)).toBe(1);', '  } catch {', '    // cleanup', '  }', '});'];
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
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-weak-gone-')));
    dirs.push(dir);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"wg","type":"module"}\n');
    writeFileSync(join(dir, 'src/price.ts'), PRICE_SOURCE);
    writeFileSync(join(dir, 'src/price.spec.ts'), EMPTY_SPEC);
    if (!legacyDeleted) writeFileSync(join(dir, 'src/legacy.ts'), '/** l */\nexport function legacyCheck(n: number): boolean {\n  return n > 1;\n}\n');
    const diff = [
      ...PRICE_HUNK,
      ...SPEC_HEADER,
      '@@ -2 +1,0 @@', "-import { legacyCheck } from './legacy.js';", '@@ -4 +2,0 @@', `-${LEGACY_ASSERTION}`,
      ...(legacyDeleted ? deletionHunk('src/legacy.ts', ['/** l */', 'export function legacyCheck(n: number): boolean {', '  return n > 1;', '}']) : []),
      '',
    ].join('\n');
    stubEdit(dir, diff, legacyDeleted ? ['src/legacy.ts'] : []);
    const result = await runAudit({ projectRoot: dir, scope: [join(dir, 'src/price.ts')] } as never);
    return violationsOf(result).filter((v) => v.rule === 'weakened-test').map((v) => ({ ...v, file: v.file.replace(`${dir}/`, '') }));
  }

  it('does not report it when the same edit deletes the module the function came from', async () => {
    expect(await removedLegacyAssertion(true)).toEqual([]);
  });

  it('still reports it when the function\'s module still exists', async () => {
    const found = await removedLegacyAssertion(false);
    expect(found.map((v) => v.message.includes('expect(legacyCheck(1)).toBe(false);'))).toEqual([true]);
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
   * `legacyCheck` is still exported. `changed` audits both edited sources.
   */
  async function editedLegacyModule(exportRemoved: boolean): Promise<Violation[]> {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-weak-export-')));
    dirs.push(dir);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"we","type":"module"}\n');
    writeFileSync(join(dir, 'src/price.ts'), PRICE_SOURCE);
    writeFileSync(join(dir, 'src/price.spec.ts'), EMPTY_SPEC);
    const after = exportRemoved
      ? ['/** c */', 'export function current(n: number): boolean {', '  return n > 2;', '}']
      : ['/** l */', 'export function legacyCheck(value: number): boolean {', '  return value > 1;', '}'];
    writeFileSync(join(dir, 'src/legacy.ts'), `${after.join('\n')}\n`);
    const diff = [
      ...PRICE_HUNK,
      ...SPEC_HEADER,
      '@@ -2 +1,0 @@', "-import { legacyCheck } from './legacy.js';", '@@ -4 +2,0 @@', `-${LEGACY_ASSERTION}`,
      'diff --git a/src/legacy.ts b/src/legacy.ts', '--- a/src/legacy.ts', '+++ b/src/legacy.ts', '@@ -1,4 +1,4 @@',
      ...BEFORE.map((l) => `-${l}`), ...after.map((l) => `+${l}`),
      '',
    ].join('\n');
    stubEdit(dir, diff);
    const result = await runAudit({ projectRoot: dir, scope: [join(dir, 'src/price.ts'), join(dir, 'src/legacy.ts')] } as never);
    return violationsOf(result).filter((v) => v.rule === 'weakened-test').map((v) => ({ ...v, file: v.file.replace(`${dir}/`, '') }));
  }

  it('does not report it: the module no longer exports what the assertion called', async () => {
    expect(await editedLegacyModule(true)).toEqual([]);
  });

  it('still reports it when the edited module still exports the function', async () => {
    const found = await editedLegacyModule(false);
    expect(found.map((v) => v.message.includes('expect(legacyCheck(1)).toBe(false);'))).toEqual([true]);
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
  async function deletedClassSpec(legacyDeleted: boolean): Promise<Violation[]> {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-weak-subject-')));
    dirs.push(dir);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"name":"ws","type":"module"}\n');
    writeFileSync(join(dir, 'src/price.ts'), PRICE_SOURCE);
    if (!legacyDeleted) writeFileSync(join(dir, 'src/legacy.ts'), `${LEGACY_CLASS.join('\n')}\n`);
    const diff = [
      ...PRICE_HUNK,
      ...deletionHunk('src/legacy.spec.ts', SPEC_LINES),
      ...(legacyDeleted ? deletionHunk('src/legacy.ts', LEGACY_CLASS) : []),
      '',
    ].join('\n');
    stubEdit(dir, diff, legacyDeleted ? ['src/legacy.spec.ts', 'src/legacy.ts'] : ['src/legacy.spec.ts']);
    const result = await runAudit({ projectRoot: dir, scope: [join(dir, 'src/price.ts')] } as never);
    return violationsOf(result).filter((v) => v.rule === 'weakened-test').map((v) => ({ ...v, file: v.file.replace(`${dir}/`, '') }));
  }

  it('does not report its assertions when the same edit deletes the file it is named after', async () => {
    expect(await deletedClassSpec(true)).toEqual([]);
  });

  it('still reports them when that file stays', async () => {
    const found = await deletedClassSpec(false);
    expect(found.map((v) => v.message.includes('expect(result).toBe(true);'))).toEqual([true]);
  });
});

describe('a deleted Go test file whose subject beside it the edit also deletes', () => {
  // A Go test shares its subject's package directory and imports nothing of it.
  const TEST_LINES = [
    'package handler',
    '',
    'import "testing"',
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
    '@@ -4 +4 @@', '-func Ping() string { return "pong!" }', '+func Ping() string { return "pong" }'];

  /** An edit that changes ping.go and deletes crypto_test.go; with `subjectDeleted`, also crypto.go beside it. */
  async function deletedGoTest(subjectDeleted: boolean): Promise<Violation[]> {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-weak-go-subject-')));
    dirs.push(dir);
    mkdirSync(join(dir, 'internal/handler'), { recursive: true });
    writeFileSync(join(dir, 'go.mod'), 'module example.com/svc\n\ngo 1.22\n');
    writeFileSync(join(dir, 'internal/handler/ping.go'), OTHER);
    if (!subjectDeleted) writeFileSync(join(dir, 'internal/handler/crypto.go'), `${SUBJECT.join('\n')}\n`);
    const diff = [
      ...OTHER_HUNK,
      ...deletionHunk('internal/handler/crypto_test.go', TEST_LINES),
      ...(subjectDeleted ? deletionHunk('internal/handler/crypto.go', SUBJECT) : []),
      '',
    ].join('\n');
    stubEdit(dir, diff, subjectDeleted
      ? ['internal/handler/crypto_test.go', 'internal/handler/crypto.go']
      : ['internal/handler/crypto_test.go']);
    const result = await runAudit({ projectRoot: dir, scope: [join(dir, 'internal/handler/ping.go')] } as never);
    return violationsOf(result).filter((v) => v.rule === 'weakened-test').map((v) => ({ ...v, file: v.file.replace(`${dir}/`, '') }));
  }

  it('does not report its assertions when the same edit deletes the file beside it of its name', async () => {
    expect(await deletedGoTest(true)).toEqual([]);
  });

  it('still reports them when that file stays', async () => {
    const found = await deletedGoTest(false);
    expect(found.map((v) => v.message.includes('t.Fatalf("status = %q, want idle", got)'))).toEqual([true]);
  });
});
