/**
 * unescaped-html-interpolation on a node's decoded text: `nodeValue`,
 * `textContent` and `innerText` return text with its entities decoded, so
 * writing it into an HTML sink undoes any escaping done before.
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

/** The unescaped-html findings of a one-file project, as `line message`. */
async function findings(source: string): Promise<{ line: number; message: string }[]> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-html-decoded-'));
  dirs.push(dir);
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'highlight.ts'), source, 'utf-8');
  const result: any = await runAudit({ projectRoot: dir, writeToLedger: false });
  const out: { line: number; message: string }[] = [];
  for (const r of Object.values<any>(result.analyzerResults ?? {})) {
    for (const v of r?.violations ?? []) {
      if ((v.rule ?? v.ruleId) === 'unescaped-html-interpolation') out.push({ line: v.line, message: v.message });
    }
  }
  return out;
}

describe('unescaped-html-interpolation on decoded DOM text', () => {
  it('reports a text node value written back into innerHTML', async () => {
    const found = await findings([
      'export function mark(node: Node, k: string) {',
      '  const span = document.createElement("span");',
      '  span.innerHTML = node.nodeValue?.replace(new RegExp(k, "g"), "<mark>" + k + "</mark>") ?? "";',
      '}',
      '',
    ].join('\n'));
    expect(found.map((f) => f.line)).toEqual([3]);
    expect(found[0].message).toContain('nodeValue');
    expect(found[0].message).toContain('decoded');
  });

  it('follows a local binding of the decoded text', async () => {
    const found = await findings([
      'export function copy(from: HTMLElement, to: HTMLElement) {',
      '  const text = from.textContent;',
      '  to.innerHTML = text;',
      '}',
      '',
    ].join('\n'));
    expect(found.map((f) => f.line)).toEqual([2]);
  });

  it('stays clean when the decoded text is escaped again or written as text', async () => {
    const found = await findings([
      'const escapeHtml = (s: string) => s.replace(/[&<>"\']/g, "");',
      'export function safe(node: Node, span: HTMLElement, out: HTMLElement) {',
      '  span.innerHTML = escapeHtml(node.textContent ?? "");',
      '  out.textContent = node.nodeValue;',
      '  out.innerHTML = node.innerHTML;',
      '}',
      '',
    ].join('\n'));
    expect(found).toEqual([]);
  });
});
