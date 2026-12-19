/**
 * unescaped-html-interpolation across files: a template an exported function
 * returns, reaching an HTML sink in another file through an import. The
 * finding sits on the template; the caller's argument decides a parameter.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAudit } from '../auditRunner.js';
import { initializeLanguages, initParsers } from '../languages/index.js';

const dirs: string[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function project(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-html-xfile-'));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    await mkdir(join(full, '..'), { recursive: true });
    await writeFile(full, content, 'utf-8');
  }
  return dir;
}

/** The run's unescaped-html findings as `file:line message`. */
async function htmlFindings(files: Record<string, string>): Promise<{ file: string; line: number; message: string }[]> {
  const dir = await project(files);
  const result: any = await runAudit({ projectRoot: dir, writeToLedger: false });
  const out: { file: string; line: number; message: string }[] = [];
  for (const r of Object.values<any>(result.analyzerResults ?? {})) {
    for (const v of r?.violations ?? []) {
      if ((v.rule ?? v.ruleId) !== 'unescaped-html-interpolation') continue;
      out.push({ file: String(v.file).slice(dir.length + 1), line: v.line, message: v.message });
    }
  }
  return out;
}

const VIEW = (arg: string) => [
  "import { bold } from './render';",
  'export function View({ text }: { text: string }) {',
  `  return <div dangerouslySetInnerHTML={{ __html: bold(${arg}) }} />;`,
  '}',
  '',
].join('\n');

describe('unescaped-html-interpolation across files', () => {
  it('reports a parameter template another file passes an unescaped value', async () => {
    const found = await htmlFindings({
      'src/render.ts': 'export const bold = (s: string) => `<b>${s}</b>`;\n',
      'src/View.tsx': VIEW('text'),
    });
    expect(found.map((f) => `${f.file}:${f.line}`)).toEqual(['src/render.ts:1']);
    expect(found[0].message).toContain('src/View.tsx:3');
  });

  it('reports a member-access template whatever the caller passes', async () => {
    const found = await htmlFindings({
      'src/render.ts': 'export function bold(s: { text: string }) {\n  return `<b>${s.text}</b>`;\n}\n',
      'src/View.tsx': VIEW('{ text }'),
    });
    expect(found.map((f) => `${f.file}:${f.line}`)).toEqual(['src/render.ts:2']);
  });

  it('stays clean when the caller escapes the argument', async () => {
    const found = await htmlFindings({
      'src/render.ts': 'export const bold = (s: string) => `<b>${s}</b>`;\n',
      'src/View.tsx': VIEW('escapeHtml(text)').replace("import { bold } from './render';", "import { bold } from './render';\nimport { escapeHtml } from './escape';"),
      'src/escape.ts': "export const escapeHtml = (s: string) => s.replace(/[&<>\"']/g, '');\n",
    });
    expect(found).toEqual([]);
  });

  it('reports when any one of several callers passes an unescaped value', async () => {
    const found = await htmlFindings({
      'src/render.ts': 'export const bold = (s: string) => `<b>${s}</b>`;\n',
      'src/Safe.tsx': VIEW('escapeHtml(text)').replace("import { bold } from './render';", "import { bold } from './render';\nimport { escapeHtml } from './escape';"),
      'src/escape.ts': "export const escapeHtml = (s: string) => s.replace(/[&<>\"']/g, '');\n",
      'src/Unsafe.tsx': VIEW('text'),
    });
    expect(found.map((f) => `${f.file}:${f.line}`)).toEqual(['src/render.ts:1']);
    expect(found[0].message).toContain('src/Unsafe.tsx');
  });

  it('does not report a template no sink reaches', async () => {
    const found = await htmlFindings({
      'src/render.ts': 'export const bold = (s: string) => `<b>${s}</b>`;\n',
      'src/log.ts': "import { bold } from './render';\nexport const line = (t: string) => console.log(bold(t));\n",
    });
    expect(found).toEqual([]);
  });
});
