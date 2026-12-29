/**
 * A test weakened in the same edit that changes the code it tests.
 *
 * Assertions are the calls each runner documents: Jest/Vitest `expect(`,
 * node:assert and chai `assert(` / `assert.<method>(`, Go's testing.T
 * `t.Error*` / `t.Fatal*` / `t.Fail*`, and testify `assert.` / `require.`.
 * A loosened matcher swaps a value check (`toEqual`, `toBe`, ...) for an
 * existence or truthiness check (`toBeDefined`, `toBeTruthy`, ...) on the same
 * subject. An added `try {` whose catch asserts nothing swallows the failure.
 *
 * Which files are tests is the project's coverage `testGlobs`. The finding is
 * reported on the changed code under test, never on the test file: a test
 * excluded from the audit by config is still read as evidence.
 */
import path from 'node:path';
import type { DiffLine, FileDiff, SourceEdit } from '../facts/edits.js';
import { supportForFile } from './languageSupport.js';
import type { TestSupportModule } from './types.js';

/** One weakening of a test file. */
export interface WeakenedTest {
  kind: 'assertion-removed' | 'matcher-loosened' | 'catch-wrapped';
  /** The test file (absolute). */
  testFile: string;
  /** The weakened line as it was (removed) or is (try added). */
  text: string;
  /** Its line in the test file, on the side it was read from. */
  testLine: number;
}

/** A retrying wrapper an assertion may sit in unchanged: `await vi.waitFor(() => expect(…))`, testing-library's `waitFor(async () => { expect(…`. */
const WAIT_FOR = /(?:(?:vi|jest)\.)?waitFor\s*\(\s*(?:async\s*)?\(\s*\)\s*=>\s*\{?\s*/.source;
/** A one-line test whose arrow body is the assertion: `it('adds', () => expect(total).toBe(4));`, or `=> { expect(…); }`. */
const ONE_LINE_TEST = String.raw`(?:test|it)(?:\.\w+)*\s*\(.*?=>\s*\{?\s*`;
const ASSERTION = new RegExp(String.raw`^\s*(?:${ONE_LINE_TEST})?(?:await\s+)?(?:${WAIT_FOR})?(?:expect(?:\.\w+)?\s*\(|assert(?:\.\w+)?\s*\(|t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(|(?:assert|require)\.\w+\s*\()`);
const VALUE_MATCHER = /\.(?:not\.)?(?:toEqual|toStrictEqual|toBe|toMatchObject|toHaveLength|toContain|toContainEqual|toHaveProperty|toMatch|toThrow)\s*\(\s*\S/;
const LOOSE_MATCHER = /\.(?:toBeDefined|toBeTruthy|toBeFalsy|not\.toBeNull|not\.toBeUndefined|toThrow)\s*\(\s*\)/;

/** The subject of an `expect(...)` line: its argument text, whitespace-free. */
function subject(text: string): string | undefined {
  const m = /expect\s*\((.*?)\)\s*\./.exec(text);
  return m?.[1].replace(/\s+/g, '');
}

const isAssertion = (l: DiffLine): boolean => ASSERTION.test(l.text);

/**
 * The assertion lines a diff adds, trimmed: what another file's removed
 * assertion is matched against to tell a move from a removal.
 * @param diff - One file's edit.
 * @returns The added assertions' text.
 */
export function addedAssertionTexts(diff: FileDiff): string[] {
  return diff.added.filter(isAssertion).map((l) => l.text.trim());
}

/** Loosened matchers: a removed value check and an added loose check on the same subject. */
function loosened(diff: FileDiff): WeakenedTest[] {
  const added = diff.added.filter((l) => LOOSE_MATCHER.test(l.text) && !VALUE_MATCHER.test(l.text));
  return diff.removed.flatMap((r) => {
    const s = VALUE_MATCHER.test(r.text) ? subject(r.text) : undefined;
    const pair = s ? added.find((a) => subject(a.text) === s) : undefined;
    return pair ? [{ kind: 'matcher-loosened' as const, testFile: diff.file, text: `${r.text.trim()} → ${pair.text.trim()}`, testLine: pair.line }] : [];
  });
}

/** Removed assertions in excess of the added ones, less those a loosening replaced. */
function removedAssertions(diff: FileDiff, loose: readonly WeakenedTest[]): WeakenedTest[] {
  const removed = diff.removed.filter(isAssertion);
  const excess = removed.length - diff.added.filter(isAssertion).length;
  if (excess <= 0 || loose.length > 0) return [];
  // An assertion whose subject an added assertion still checks was rewritten; the
  // ones nothing replaced were removed.
  const addedSubjects = new Set(diff.added.filter(isAssertion).map((a) => subject(a.text)).filter(Boolean));
  const unpaired = removed.filter((r) => !addedSubjects.has(subject(r.text)));
  const gone = unpaired.length >= excess ? unpaired.slice(0, excess) : removed.slice(-excess);
  return gone.map((r) => ({ kind: 'assertion-removed' as const, testFile: diff.file, text: r.text.trim(), testLine: r.line }));
}

/** An added `try {` whose added `catch` block asserts nothing before it closes. */
function catchWrapped(diff: FileDiff): WeakenedTest[] {
  const out: WeakenedTest[] = [];
  const lines = diff.added;
  lines.forEach((l, i) => {
    if (!/^\s*try\s*\{/.test(l.text)) return;
    const c = lines.findIndex((x, j) => j > i && /\bcatch\b/.test(x.text));
    if (c < 0) return;
    const body = lines.slice(c, c + 4);
    if (body.some(isAssertion) || body.some((x) => /\bthrow\b/.test(x.text))) return;
    out.push({ kind: 'catch-wrapped', testFile: diff.file, text: l.text.trim(), testLine: l.line });
  });
  return out;
}

/**
 * Every weakening in one test file's diff.
 * @param diff - Both sides of the test file's edit.
 * @returns The weakenings.
 */
export function findWeakenings(diff: FileDiff): WeakenedTest[] {
  const loose = loosened(diff);
  return [...loose, ...removedAssertions(diff, loose), ...catchWrapped(diff)];
}

/** An ES import line: its clause (`{ a, b as c }`, `d`, `* as ns`, `d, { a }`) and specifier. */
const IMPORT_LINE = /^\s*import\s+(?:type\s+)?(.+?)\s+from\s+['"]([^'"]+)['"]/;
/** A called name, or the root of a called member chain (`ns` in `ns.fn(`). */
const CALLED = /([A-Za-z_$][\w$]*)(?:\s*\.\s*[\w$]+)*\s*\(/g;
/** A JSX component a test renders: `<TagsSection`. */
const JSX_COMPONENT = /<([A-Z][\w$]*)/g;

/** The local names an import clause binds. */
function boundNames(clause: string): string[] {
  const names: string[] = [];
  const braces = /\{([^}]*)\}/.exec(clause);
  if (braces) {
    for (const part of braces[1].split(',')) {
      const local = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()?.trim();
      if (local) names.push(local);
    }
  }
  const outside = clause.replace(/\{[^}]*\}/, '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const part of outside) names.push(part.replace(/^\*\s+as\s+/, '').trim());
  return names;
}

/**
 * Each import statement in the lines, as one line of text: a brace list
 * wrapped over consecutive lines (`import {\n  a,\n} from './x'`, Prettier's
 * layout) is joined until the brace closes.
 */
function importStatements(lines: readonly DiffLine[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*import\b(?!\s*\()/.test(lines[i].text)) continue;
    let text = lines[i].text;
    let j = i;
    while (/\{[^}]*$/.test(text) && j + 1 < lines.length && lines[j + 1].line === lines[j].line + 1 && j - i < 40) {
      j++;
      text += ` ${lines[j].text.trim()}`;
    }
    out.push(text);
    i = j;
  }
  return out;
}

/** Each name the lines import, mapped to the specifier it comes from. */
function importsIn(lines: readonly DiffLine[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const text of importStatements(lines)) {
    const m = IMPORT_LINE.exec(text);
    if (m) for (const name of boundNames(m[1])) out.set(name, m[2]);
  }
  return out;
}

/** A module a test reaches without binding a name: a side-effect import, a mock, a `require`, a dynamic `import()`. */
const MODULE_REFERENCE = /^\s*import\s+['"]([^'"]+)['"]|\b(?:vi|jest)\.(?:mock|doMock)\s*\(\s*['"]([^'"]+)['"]|\brequire\s*\(\s*['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g;

/** Every module specifier the lines reach: imported names' modules, and the modules referenced without one. */
function modulesIn(lines: readonly DiffLine[]): string[] {
  const out = new Set(importsIn(lines).values());
  for (const l of lines) for (const m of l.text.matchAll(MODULE_REFERENCE)) out.add((m[1] ?? m[2] ?? m[3] ?? m[4]) as string);
  return [...out];
}


/** Each name the lines import inside braces (`{ a, b as c }`): local name → the specifier and the name the module exports it as. */
function namedImportsIn(lines: readonly DiffLine[]): Map<string, { specifier: string; imported: string }> {
  const out = new Map<string, { specifier: string; imported: string }>();
  for (const text of importStatements(lines)) {
    const m = IMPORT_LINE.exec(text);
    const braces = m ? /\{([^}]*)\}/.exec(m[1]) : null;
    if (!m || !braces) continue;
    for (const part of braces[1].split(',')) {
      const [imported, local] = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/).map((x) => x.trim());
      if (imported) out.set(local || imported, { specifier: m[2], imported });
    }
  }
  return out;
}

/**
 * The file among `files` that an import specifier written in `testFile` names,
 * through the language's own resolver: a relative path, a tsconfig `paths`
 * alias of the config governing the test (`@/lib/tag`), or the `@/`/`~/`
 * fallback. Undefined when it names none of them or the language resolves no
 * file-scoped imports.
 */
/**
 * Whether an import specifier names project code: a relative path, a path alias the importing
 * file's config maps, or a package of the project's own workspace. A library's or test
 * framework's package is not.
 */
function isProjectSpecifier(specifier: string, importer: string): boolean {
  const support = supportForFile(importer);
  return !support.isPackageSpecifier(specifier) || support.isPathsAlias?.(specifier, importer) === true
    || support.isWorkspacePackage?.(specifier, importer) === true;
}

function resolvesTo(specifier: string, testFile: string, files: ReadonlySet<string>, projectRoot: string | undefined): string | undefined {
  if (files.size === 0) return undefined;
  const written = specifier === '.' || specifier === '..' ? `${specifier}/` : specifier;
  const resolved = supportForFile(testFile).resolveImport?.(written, testFile, files, projectRoot, undefined);
  return resolved?.kind === 'in-repo' ? resolved.path : undefined;
}

/**
 * Each audited module's exports after the edit: module file (absolute) → the
 * names it exports (`*` for a star re-export). A module absent from the map
 * was not read, so nothing is known about what it exports.
 */
export type ExportsAfterEdit = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * Whether a removed assertion tested code the same edit deletes: every imported
 * name it calls came, through an import line the edit also removes, from a
 * module the edit deletes, or from a module that, after the edit, no longer
 * exports the name it was imported as; and none is imported again on an added
 * line. Such an assertion has nothing left to check. A removed assertion of
 * code that still exists is not excused, whatever happens to its import: a
 * module still exporting the name (or re-exporting `*`), or one whose exports
 * were not read, keeps the finding.
 *
 * @param weakening - One weakening of the test file.
 * @param diff - The test file's diff.
 * @param deleted - The files the edit deletes (absolute).
 * @param exportsAfter - The audited modules' exports after the edit.
 * @param projectRoot - The project root, for resolving the test's tsconfig path aliases.
 * @param supportModules - Project modules' package re-exports, by file; a call of a name one hands on from a package is not the subject.
 * @returns Whether the weakening is the removal of a deleted function's test.
 */
export function testsDeletedCode(
  weakening: WeakenedTest, diff: FileDiff, deleted: ReadonlySet<string>, exportsAfter: ExportsAfterEdit = new Map(), projectRoot?: string,
  supportModules: ReadonlyMap<string, TestSupportModule> = new Map(),
): boolean {
  if (weakening.kind !== 'assertion-removed' || (deleted.size === 0 && exportsAfter.size === 0)) return false;
  const removedImports = importsIn(diff.removed);
  const removedNamed = namedImportsIn(diff.removed);
  const read = new Set(exportsAfter.keys());
  const addedImports = importsIn(diff.added);
  const goneFromModule = (name: string): boolean => {
    const named = removedNamed.get(name);
    if (!named) return false;
    const module = resolvesTo(named.specifier, diff.file, read, projectRoot);
    const exported = module ? exportsAfter.get(module) : undefined;
    return exported !== undefined && !exported.has(named.imported) && !exported.has('*');
  };
  // Only project code can have been deleted: a test framework's or library's
  // name (`expect` from vitest, whose import a deleted test file also removes)
  // is not the subject, unless its specifier is project code (a workspace package, a path
  // alias) or a bare tsconfig alias to a known module.
  const known = new Set([...read, ...deleted]);
  const fromProject = (name: string): boolean => {
    const specifier = removedImports.get(name) as string;
    return isProjectSpecifier(specifier, diff.file) || resolvesTo(specifier, diff.file, known, projectRoot) !== undefined;
  };
  const calledNames = [...weakening.text.matchAll(CALLED)].map((m) => m[1]);
  const called = calledNames.filter((name) => removedImports.has(name) && fromProject(name));
  // An assertion that calls no project import at all checks what the removed
  // lines of its own test built: `render(<SpaceMark …/>)` or `const months =
  // count(…)` above it. One that calls a kept import (`formatDate`) tests that.
  const keptImports = importsIn(afterLines(diff));
  // A kept project import the assertion calls, itself or as a receiver
  // (`fmt.price(2)`), is what it tests, unless its module hands that name on
  // from a package (`screen` from a project's test-utils): that is the harness.
  const keptNamed = namedImportsIn(afterLines(diff));
  const handedOn = (name: string, specifier: string): boolean => {
    const module = resolvesTo(specifier, diff.file, new Set(supportModules.keys()), projectRoot);
    const entry = module ? supportModules.get(module) : undefined;
    if (!entry) return false;
    // A namespace or default import (`h.buildCart(`) reaches the module's own code too.
    const imported = keptNamed.get(name)?.imported;
    if (imported === undefined) return false;
    return entry.packageNames.includes(imported) || (entry.packageStar && !entry.localStar && !entry.ownNames.includes(imported));
  };
  const callsKept = calledNames.some((name) => {
    const specifier = keptImports.get(name);
    return specifier !== undefined && isProjectSpecifier(specifier, diff.file) && !handedOn(name, specifier);
  });
  const inTest = (): string[] => {
    const test = enclosingRemovedTest(diff, weakening.testLine).map((l) => l.text).join('\n');
    return [...removedImports.keys()].filter((name) => fromProject(name) && mentions(test, name));
  };
  const imported = called.length > 0 ? called : callsKept ? [] : inTest();
  return imported.length > 0
    && imported.every((name) => !addedImports.has(name)
      && (resolvesTo(removedImports.get(name) as string, diff.file, deleted, projectRoot) !== undefined || goneFromModule(name)));
}

/** A test helper a call can reach: where it is declared, its parameters, and its statement body. */
export interface TestHelper { file: string; parameters: readonly string[]; body: string }

/** The test files' helpers, by the name a call reaches them through. */
export type HelperBodies = ReadonlyMap<string, readonly TestHelper[]>;

const CALL_WITH_ARGS = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*(?:\[[^\]]*\])?\s*\(([^()]*)\)/g;
const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const WORDS = /[A-Za-z_$][\w$]*/g;
const STRING_LITERALS = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`[^`]*`/g;

/** The test file's lines after the edit, numbered. */
const afterLines = (diff: FileDiff): DiffLine[] => (diff.after ?? '').split('\n').map((text, i) => ({ line: i + 1, text }));

/**
 * The removed lines an assertion's test ran: its own test, cut at the test
 * openers (`it(`, `test(`) before and after it so a neighbouring removed test
 * is not read as its setup, plus the removed setup that runs before it (see
 * setupBefore); not the imports above that.
 */
function enclosingRemovedTest(diff: FileDiff, line: number): DiffLine[] {
  const block = removedBlock(diff, line);
  const at = block.findIndex((l) => l.line === line);
  let from = 0;
  for (let i = at; i >= 0; i--) if (TEST_OPENER.test(block[i].text)) { from = i; break; }
  let to = block.length;
  for (let i = at + 1; i < block.length; i++) if (TEST_OPENER.test(block[i].text)) { to = i; break; }
  // A test opened on line `from` ends at its own closing bracket (a one-line
  // test does not run into the next describe); never before the assertion.
  const end = TEST_OPENER.test(block[from].text) ? Math.max(at + 1, Math.min(to, statementEnd(block, from))) : to;
  return [...setupBefore(block, from), ...block.slice(from, end)];
}

/** One past the line where the statement opening on line `from` closes its brackets (string contents ignored); the block's end when it never does. */
function statementEnd(block: readonly DiffLine[], from: number): number {
  let depth = 0;
  for (let i = from; i < block.length; i++) {
    depth += bracketBalance(block[i].text);
    if (depth <= 0) return i + 1;
  }
  return block.length;
}

/** Opening minus closing brackets on a line, string contents and comments (`// works :)`) ignored. */
function bracketBalance(text: string): number {
  let n = 0;
  for (const ch of text.replace(STRING_LITERALS, '""').replace(/\/\*.*?\*\/|\/\/.*$/g, '')) {
    if (ch === '{' || ch === '(') n++;
    else if (ch === '}' || ch === ')') n--;
  }
  return n;
}

/**
 * The removed lines that run before the test opening at `from`, read back by
 * bracket depth (string contents ignored): the openers of the suites enclosing
 * it, and, in each, the statements before it that are not tests or suites of
 * their own (`beforeEach(() => render(<Mark />))`, `const user = setup()`).
 * At module level only hooks count: the imports there are not a test's setup.
 * Every test in a suite gets its hooks; a sibling suite's hooks are never read.
 */
function setupBefore(block: readonly DiffLine[], from: number): DiffLine[] {
  const kept: Array<{ lines: DiffLine[]; level: number }> = [];
  let level = 0;
  let depth = 0;
  let end = from - 1;
  for (let i = from - 1; i >= 0; i--) {
    if (depth === 0) end = i;
    depth -= bracketBalance(block[i].text);
    if (depth < 0) {
      // This line opens a scope the test sits in: keep its opener (`describe('Mark', () => {`).
      kept.push({ lines: [block[i]], level });
      level++;
      depth = 0;
    } else if (depth === 0 && !TEST_OPENER.test(block[i].text) && !SUITE_OPENER.test(block[i].text)) {
      kept.push({ lines: block.slice(i, end + 1), level });
    }
  }
  return kept.filter((k) => k.level < level || HOOK_OPENER.test(k.lines[0].text)).reverse().flatMap((k) => k.lines);
}

/** The run of consecutive removed lines that holds `line`: the check as it was written. */
function removedBlock(diff: FileDiff, line: number): DiffLine[] {
  const at = new Set(diff.removed.map((r) => r.line));
  let lo = line;
  let hi = line;
  while (at.has(lo - 1)) lo--;
  while (at.has(hi + 1)) hi++;
  return diff.removed.filter((r) => r.line >= lo && r.line <= hi);
}

/** Whether parameter `word` (a rest parameter's name without its `...`) appears as a whole identifier in `text`; a destructured parameter never does. */
const mentions = (text: string | undefined, word: string): boolean => {
  const name = word.replace(/^\.\.\./, '');
  if (!text || !IDENTIFIER.test(name)) return false;
  return new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(text.replace(STRING_LITERALS, ''));
};

/**
 * Whether a helper's body asserts on one of its parameters: an assertion line,
 * or the line right before it (the `if` / `case` that guards it), reads the
 * parameter (`case o := <-done:` then `t.Fatalf(…, o)`).
 */
function assertsOn(helper: TestHelper, parameter: string): boolean {
  const lines = helper.body.split('\n');
  return lines.some((l, k) => ASSERTION.test(l) && (mentions(l, parameter) || mentions(lines[k - 1], parameter)));
}

/**
 * Whether a removed assertion moved into a test helper: the edit adds a call to
 * a function declared in a test file (for a Go test, in its own package
 * directory), passing a value the removed check read (outside its strings, and
 * not the assertion's own handle `t`), into a parameter the helper asserts on
 * (`select { case r := <-done: t.Fatalf(…) }` becomes `awaitDone(t, done)`). A
 * helper that only asserts on something else (`mustGet(t, store, id)` checking
 * its own error) keeps the finding.
 * @param weakening - One weakening of the test file.
 * @param diff - The test file's diff.
 * @param helpers - The test files' helpers, by name.
 * @returns Whether the check now runs inside the called helper.
 */
export function testsMovedIntoHelper(weakening: WeakenedTest, diff: FileDiff, helpers: HelperBodies): boolean {
  if (weakening.kind !== 'assertion-removed' || helpers.size === 0) return false;
  const handle = /^\s*(?:await\s+)?([A-Za-z_$][\w$]*)\./.exec(weakening.text)?.[1];
  const read = new Set(removedBlock(diff, weakening.testLine).flatMap((l) => l.text.replace(STRING_LITERALS, '').match(WORDS) ?? []));
  if (handle) read.delete(handle);
  const samePackage = (h: TestHelper): boolean => !diff.file.endsWith('.go') || path.dirname(h.file) === path.dirname(diff.file);
  return diff.added.some((line) => [...line.text.matchAll(CALL_WITH_ARGS)].some(([, callee, args]) => {
    const passed = args.split(',').map((a) => a.trim());
    return (helpers.get(callee) ?? []).filter(samePackage).some((h) =>
      passed.some((a, i) => IDENTIFIER.test(a) && read.has(a) && h.parameters[i] !== undefined && assertsOn(h, h.parameters[i])));
  }));
}

/**
 * Whether a deleted test file's subject is deleted by the same edit: it is
 * named after a file the edit deletes and either imports that file or sits
 * beside it (a test that shares its subject's package directory imports
 * nothing: `crypto_test.go` tests `crypto.go`), or every project module it
 * imports is a file the edit deletes (`calendar-month-picker.test.tsx` importing
 * only `@/components/CalendarView/MonthPicker`). A path alias and a package of the
 * project's own workspace are project modules: a test of `@acme/pricing` deleted
 * with its fixture still tests code that exists. Then every check it held was
 * of code that no longer exists, whether or not an assertion calls the subject
 * directly (a class-based spec builds the subject in setup and asserts on its
 * results).
 * @param diff - The deleted test file's diff (removed lines only).
 * @param deleted - The files the edit deletes (absolute).
 * @param projectRoot - The project root, for resolving the test's tsconfig path aliases.
 * @returns True when the test's named subject is among the deleted files.
 */
export function testsDeletedSubject(diff: FileDiff, deleted: ReadonlySet<string>, projectRoot?: string): boolean {
  if (!diff.deleted || deleted.size === 0) return false;
  const own = stem(diff.file);
  const dir = path.dirname(diff.file);
  const besideIt = [...deleted].some((file) =>
    file !== diff.file && path.dirname(file) === dir && stem(file) === own && path.basename(file) === own + path.extname(file));
  if (besideIt) return true;
  const imports = modulesIn(diff.removed).map((specifier) => ({
    specifier, gone: resolvesTo(specifier, diff.file, deleted, projectRoot) !== undefined,
  }));
  if (imports.some(({ specifier, gone }) => gone && stem(specifier) === own)) return true;
  const fromProject = imports.filter(({ specifier, gone }) => gone || isProjectSpecifier(specifier, diff.file));
  return fromProject.length > 0 && fromProject.every(({ gone }) => gone);
}

const TEST_OPENER = /^\s*(?:test|it)(?:\.\w+)*\s*[(`]/;
/** A setup hook: `beforeEach(`, `beforeAll(`. */
const HOOK_OPENER = /^\s*(?:beforeEach|beforeAll)\s*\(/;
/** A suite of its own: `describe(`, `describe.each(…)(`. */
const SUITE_OPENER = /^\s*describe(?:\.\w+)*\s*\(/;

/** What the edit removed from and added to each audited source file, by absolute path. */
export type SourceEdits = Readonly<Record<string, SourceEdit>>;

/**
 * Whether a removed test drove a feature the same edit removed from the module
 * it imports: that module survives, but the edit drops one of its own imports,
 * either of a file the edit deletes (`TagsSection` dropping `./TagBlurMenu`)
 * or of a name its module no longer exports (`getTagRuleUsage` from
 * `@/lib/tag`). A name the module imports again in the same edit, from
 * anywhere, was moved, not dropped. The removed test must name what was dropped
 * (`opens the blur menu` for `TagBlurMenu`; `settings-tag-rule-count.test.tsx` for
 * `getTagRuleUsage`), in its text or its file's name: a word of the dropped name
 * that is not also a word of the surviving module's own name. Names the test
 * calls or renders are its subject's API and are not read (`getTax(10)` shares
 * `get` with a dropped `getRounded` without naming it). A test of the module's
 * other behaviour (`computes tax`, removed while `./round` is inlined and the
 * rate changes) is a weakening, not a removed feature. Only a whole removed test counts: a
 * deleted test file, or an assertion whose removed block opens a test (`it(`).
 * Removing a few assertions from a test that stays is not a removed feature.
 * @param weakening - The removed assertion; undefined for a deleted test file as a whole.
 * @param diff - The test file's diff.
 * @param deleted - The files the edit deletes (absolute).
 * @param exportsAfter - The audited modules' exports after the edit.
 * @param edits - What the edit removed from and added to each audited source file.
 * @param projectRoot - The project root, for resolving tsconfig path aliases.
 * @returns True when the test's subject dropped a dependency the edit removed.
 */
export function testsRemovedFeature(
  weakening: WeakenedTest | undefined, diff: FileDiff, deleted: ReadonlySet<string>,
  exportsAfter: ExportsAfterEdit, edits: SourceEdits, projectRoot?: string,
): boolean {
  const changed = new Set(Object.keys(edits));
  if (changed.size === 0) return false;
  if (weakening) {
    if (weakening.kind !== 'assertion-removed') return false;
    if (!removedBlock(diff, weakening.testLine).some((l) => TEST_OPENER.test(l.text))) return false;
  } else if (!diff.deleted) {
    return false;
  }
  const testImports = [...diff.removed, ...afterLines(diff)];
  const subjects = new Set([...importsIn(testImports).values()]
    .map((specifier) => resolvesTo(specifier, diff.file, changed, projectRoot))
    .filter((m): m is string => m !== undefined && !deleted.has(m)));
  const exported = new Set(exportsAfter.keys());
  // The test file's name describes what it tests (`settings-tag-rule-count.test.tsx`).
  // What the test calls or renders is its subject's API, not a name for the dropped feature: `getTax(10)`
  // shares `get` with a dropped `getRounded` without naming it. Its title and other text still can:
  // `it('applies the discount', () => expect(applyDiscount(100))…)` names a dropped `./discount`.
  const block = (weakening ? removedBlock(diff, weakening.testLine) : diff.removed).map((l) => l.text).join('\n')
    .replace(CALLED, ' (').replace(JSX_COMPONENT, '< ');
  const testWords = nameWords(`${stem(diff.file)}\n${block}`);
  return [...subjects].some((module) => {
    const ownWords = nameWords(stem(module));
    const namesIt = (...dropped: string[]): boolean =>
      [...new Set(dropped.flatMap((d) => [...featureWords(d)]))].some((w) => testWords.has(w) && !ownWords.has(w));
    const reimported = importsIn(edits[module]?.added ?? []);
    const dropped = [...importsIn(edits[module]?.removed ?? [])].filter(([name]) => !reimported.has(name));
    if (dropped.some(([name, specifier]) => {
      const file = resolvesTo(specifier, module, deleted, projectRoot);
      return file !== undefined && namesIt(name, stem(file));
    })) return true;
    return [...namedImportsIn(edits[module]?.removed ?? [])].filter(([name]) => !reimported.has(name)).some(([name, { specifier, imported }]) => {
      const from = resolvesTo(specifier, module, exported, projectRoot);
      const names = from ? exportsAfter.get(from) : undefined;
      return names !== undefined && !names.has(imported) && !names.has('*') && namesIt(name, imported);
    });
  });
}

/** The verbs a function name opens with (`getRounded`, `formatCents`): a test of any function may share one. */
const NAME_VERBS = new Set(['get', 'set', 'fetch', 'load', 'make', 'create', 'build', 'format', 'parse', 'compute', 'calc',
  'calculate', 'apply', 'handle', 'render', 'update', 'delete', 'remove', 'add', 'find', 'read', 'write', 'check', 'is',
  'has', 'to', 'from', 'use', 'init', 'run', 'do', 'save', 'send', 'convert', 'validate', 'normalize', 'resolve', 'map',
  'filter', 'sort', 'merge', 'process', 'generate', 'list', 'show', 'open', 'close', 'start', 'stop', 'reset', 'clear']);

/**
 * The words that identify a dropped name: all its words but a leading verb (`getRounded` gives
 * rounded; `ruleUsage` and `TagBlurMenu` keep every word), since a removed test of any function
 * may share the verb (`gets the tax`) without naming the feature.
 */
function featureWords(name: string): Set<string> {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean);
  const verbFirst = words.length > 1 && NAME_VERBS.has(words[0].toLowerCase());
  return nameWords((verbFirst ? words.slice(1) : words).join(' '));
}

/**
 * The words of identifiers and prose in `text`, lowercased, singular, three letters or more:
 * `TagBlurMenu` gives tag, blur, menu; `'opens the menus'` gives open, the, menu.
 */
function nameWords(text: string): Set<string> {
  return new Set(text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/)
    .filter((w) => w.length >= 3).map((w) => (w.length > 3 ? w.replace(/s$/, '') : w)));
}
/** A quoted or template string that is a root-relative route path: `'/api/builds'`, `` `/api/builds/${id}/like` ``. */
const ROUTE_STRING = /(["'`])(\/(?:[\w.~-]+|\$\{[^}]*\})(?:\/(?:[\w.~-]+|\$\{[^}]*\}))*)\/?(?:\?[^"'`]*)?\1/g;
const ROUTE_ROOTS = new Set(['pages', 'app', 'routes']);

/**
 * The URL segments a file-routed handler serves, or undefined when the file is
 * not under a `pages/`, `app/` or `routes/` directory: `pages/api/b/[id]/like.ts`
 * serves `api/b/[id]/like`; a trailing `index`, `route` or `+server` names its directory.
 */
function routeSegments(file: string): string[] | undefined {
  const parts = file.split(path.sep);
  let root = -1;
  for (let i = parts.length - 2; i >= 0; i--) if (ROUTE_ROOTS.has(parts[i])) { root = i; break; }
  if (root < 0) return undefined;
  const segs = parts.slice(root + 1);
  segs[segs.length - 1] = segs[segs.length - 1].replace(/\.[cm]?[jt]sx?$/, '');
  if (['index', 'route', '+server'].includes(segs[segs.length - 1])) segs.pop();
  return segs;
}

/** Whether URL segments (`${…}` is any value) are served by a handler's route segments (`[id]` is any value). */
function routeMatches(url: readonly string[], route: readonly string[]): boolean {
  if (route.length > 0 && /^\[\.\.\./.test(route[route.length - 1])) {
    return url.length >= route.length && route.slice(0, -1).every((r, i) => routeMatches([url[i]], [r]));
  }
  return url.length === route.length && url.every((u, i) => /^\[.*\]$/.test(route[i]) || u === route[i]);
}

/**
 * Whether a removed assertion checked an endpoint the same edit deletes: the
 * removed test block holding it (the run of removed lines around it, from its
 * nearest `test(`/`it(` opener) requests at least one route path, and every
 * route it requests is served by a file-routed handler the edit deletes. An
 * end-to-end test reaches its subject by URL, not import, so the import check
 * of testsDeletedCode cannot see it. A route a file the edit leaves in place
 * serves (the handler moved, `users.ts` to `users/index.ts`) is not deleted.
 * @param weakening - One weakening of the test file.
 * @param diff - The test file's diff.
 * @param deleted - The files the edit deletes (absolute).
 * @param present - The files the edit changes and leaves in place (absolute).
 * @returns Whether the assertion's endpoints are all deleted.
 */
export function testsDeletedRoute(weakening: WeakenedTest, diff: FileDiff, deleted: ReadonlySet<string>, present: ReadonlySet<string> = new Set()): boolean {
  if (weakening.kind !== 'assertion-removed' || deleted.size === 0) return false;
  const routes = [...deleted].map(routeSegments).filter((r): r is string[] => r !== undefined);
  const stillServed = [...present].map(routeSegments).filter((r): r is string[] => r !== undefined);
  if (routes.length === 0) return false;
  const removed = [...diff.removed].sort((x, y) => x.line - y.line);
  const at = removed.findIndex((r) => r.line === weakening.testLine);
  if (at < 0) return false;
  let start = at;
  while (start > 0 && removed[start - 1].line === removed[start].line - 1 && !TEST_OPENER.test(removed[start].text)) start--;
  let end = at;
  while (end + 1 < removed.length && removed[end + 1].line === removed[end].line + 1 && !TEST_OPENER.test(removed[end + 1].text)) end++;
  const urls = removed.slice(start, end + 1).flatMap((r) => [...r.text.matchAll(ROUTE_STRING)].map((m) =>
    m[2].split('/').filter(Boolean).map((s) => (s.startsWith('${') ? '*' : s))));
  return urls.length > 0 && urls.every((url) => routes.some((route) => routeMatches(url, route))
    && !stillServed.some((route) => routeMatches(url, route)));
}

/** A test file's name stem: `price` for `price.spec.ts`, `price_test.go`, `__tests__/price.ts`. */
function stem(file: string): string {
  return path.basename(file).replace(/\.[cm]?[jt]sx?$|\.go$/, '').replace(/(?:[._-](?:spec|test))+$/, '');
}

/**
 * The changed code a test's weakening is reported on: the changed source whose
 * name stem matches the test's, the one nearest the test when several do.
 * @param testFile - The weakened test (absolute).
 * @param sources - The changed, audited, non-test files (absolute), in order.
 * @returns The source file, or undefined when no changed source shares the test's name.
 */
export function codeUnderTest(testFile: string, sources: readonly string[]): string | undefined {
  const s = stem(testFile);
  // Same-named sources elsewhere (`index.ts`, `utils.ts`) are other code: the
  // nearest one, by shared directory depth, is the one the test exercises.
  const shared = (f: string): number => {
    const a = path.dirname(testFile).split(path.sep);
    const b = path.dirname(f).split(path.sep);
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    return n;
  };
  let best: string | undefined;
  for (const f of sources) if (stem(f) === s && (best === undefined || shared(f) > shared(best))) best = f;
  return best;
}
