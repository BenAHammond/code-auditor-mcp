/**
 * A doc comment that says nothing (a bare name, a placeholder, only tags) is
 * reported as saying nothing, quoting it, never as missing: "lacks a
 * documentation comment" above a comment sends the reader looking for one.
 * Hermetic: in-memory project.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runAudit } from '../../auditRunner.js';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';

type Violation = { rule?: string; file: string; message: string };
const dirs: string[] = [];
beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/**
 * Audit one file.
 * @returns Its documentation findings.
 */
async function docFindings(rel: string, content: string, manifest: Record<string, string>): Promise<Violation[]> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-empty-doc-')));
  dirs.push(dir);
  for (const [f, c] of Object.entries({ ...manifest, [rel]: content })) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), c);
  }
  const result = await runAudit({ projectRoot: dir } as never);
  return Object.values((result as { analyzerResults?: Record<string, { violations?: Violation[] }> }).analyzerResults ?? {})
    .flatMap((a) => a.violations ?? [])
    .filter((v) => /documentation/.test(v.rule ?? ''));
}

const TS = { 'package.json': '{"name":"w"}' };
describe('a doc comment that says nothing', () => {
  it.each([
    ['a bare letter', '/** F. */', 'F.'],
    ['a placeholder', '/** TODO */', 'TODO'],
    ['only a tag', '/** @returns {number} */', '@returns {number}'],
  ])('is quoted as saying nothing, not missing: %s', async (_label, doc, shown) => {
    const found = await docFindings('src/a.ts', `${doc}\nexport function f(): number {\n  return 1;\n}\n`, TS);
    const message = found.find((v) => v.message.includes("function 'f'"))?.message;
    expect(message).toBe(`exported function 'f' has a doc comment that says nothing (\`${shown}\`). Replace that comment with a sentence saying what it is for and what a caller must know to use it: a name, a placeholder or only tags tells a reader nothing.`);
  }, 60_000);

  it('is not a placeholder line beside a sentence', async () => {
    const found = await docFindings('src/a.ts', '/**\n * TODO: Can we remove this?\n * Returns an `URL` like object for server-side redirects.\n */\nexport function f(): number {\n  return 1;\n}\n', TS);
    expect(found.filter((v) => v.message.includes("function 'f'") && !/@returns|returns? value/i.test(v.message))).toEqual([]);
  }, 60_000);

  it('is not prose that opens with the word Placeholder', async () => {
    const found = await docFindings('src/a.ts', '/**\n * Placeholder constants for the planned server, replaced once the stack is configured.\n */\nexport const PLANNED = "cx22";\n', TS);
    expect(found.filter((v) => v.message.includes("'PLANNED'"))).toEqual([]);
  }, 60_000);

  it('is quoted in double quotes when it holds a backtick', async () => {
    const found = await docFindings('src/a.ts', '/** TODO: `x` */\nexport function f(): number {\n  return 1;\n}\n', TS);
    expect(found.find((v) => v.message.includes("function 'f'"))?.message).toContain('says nothing ("TODO: `x`")');
  }, 60_000);

  it.each([
    ['a TODO wrapped onto a second line', '/**\n * TODO: remove this once the migration\n * to the v2 client is complete.\n */', 'TODO: remove this once the migration to the v2 client is co…'],
    ['a JSDoc @todo with text', '/** @todo implement caching */', '@todo implement caching'],
  ])('says nothing when it is %s', async (_label, doc, shown) => {
    const found = await docFindings('src/a.ts', `${doc}\nexport function f(): number {\n  return 1;\n}\n`, TS);
    expect(found.find((v) => v.message.includes("function 'f'"))?.message).toContain(`says nothing (\`${shown}\`)`);
  }, 60_000);

  it.each([
    ['a sentence after a TODO line with no end punctuation', '/**\n * TODO: move to the workflows app\n * This route updates the status of the monitors and sends notifications.\n */'],
    ['a word before a parenthesis', '/** Stub (in-memory) implementation of the mailer used by tests. */'],
    ['a HACK note explaining the code', '/** HACK: works around a Safari bug in date parsing. */'],
    ['a marker inside a word', '/** XXX-large sizes are rendered with the compact grid. */'],
  ])('is documentation: %s', async (_label, doc) => {
    const found = await docFindings('src/a.ts', `${doc}\nexport function f(): number {\n  return 1;\n}\n`, TS);
    expect(found.filter((v) => /function 'f' (lacks|has a doc comment that says nothing)/.test(v.message))).toEqual([]);
  }, 60_000);

  it('is documentation when a sentence opens with an acronym that is also a marker', async () => {
    const found = await docFindings('src/a.ts', '/** WIP builds are skipped by the release job, so this returns early. */\nexport function f(): number {\n  return 1;\n}\n', TS);
    expect(found.filter((v) => /function 'f' (lacks|has a doc comment that says nothing)/.test(v.message))).toEqual([]);
  }, 60_000);

  it('is still missing when there is no comment', async () => {
    const found = await docFindings('src/a.ts', 'export function f(): number {\n  return 1;\n}\n', TS);
    expect(found.find((v) => v.message.includes("function 'f'"))?.message).toMatch(/^exported function 'f' lacks a documentation comment\. Add a `\/\*\* … \*\/` JSDoc block/);
  }, 60_000);

  it('is quoted for a Go placeholder, with the go doc remedy', async () => {
    const found = await docFindings('a.go', 'package a\n\n// TODO\nfunc Run() int {\n\treturn 1\n}\n', { 'go.mod': 'module example.com/a\n\ngo 1.22\n' });
    expect(found.find((v) => v.message.includes("'Run'"))?.message).toBe("exported function 'Run' has a doc comment that says nothing (`TODO`). Replace that comment with one that opens with its name, `// Run …`: a sentence saying what it is or does (go doc shows it).");
  }, 60_000);
});
