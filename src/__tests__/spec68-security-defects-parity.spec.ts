/**
 * Spec 68 §3.2 — the three security-defect rules (`command-injection-risk`,
 * `dynamic-require-of-project-path`, `unescaped-html-interpolation`) through
 * the pipeline's security-defects slice: each fixture states whether the rule
 * fires, does not, or fires an exact number of times.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runSecurityDefectsSlice } from '../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** The identity tuple a parity test pins — file, line, column, severity. */
function key(f: { file: string; line?: number; column?: number; severity: string }): string {
  return `${f.file}:${f.line ?? 0}:${f.column ?? 0}:${f.severity}`;
}

/** Run the security-defects slice; return one rule's identity multiset. */
async function parity(source: string, ruleId: string) {
  const fresh = await runSecurityDefectsSlice([{ path: 'parity.ts', content: source }]);
  const nu = fresh
    .filter((f) => f.ruleId === ruleId)
    .map((f) => key(f))
    .sort();

  return { nu };
}

/**
 * One parity case: the fixture, the rule, and what the new slice must report.
 * `fires` = at least one finding, `none` = no finding, a number = exactly that many.
 */
interface ParityCase {
  rule: string;
  name: string;
  src: string;
  expect: 'fires' | 'none' | number;
}

const CASES: ParityCase[] = [
  { rule: 'command-injection-risk', name: 'fires on a template-substitution command', src: 'execSync(`git diff --name-only ${ref}`)\n', expect: 'fires' },
  { rule: 'command-injection-risk', name: 'fires on a concatenated command', src: "exec('ls ' + dir)\n", expect: 'fires' },
  { rule: 'command-injection-risk', name: 'does NOT fire on an argv-array form (near-miss)', src: "execFileSync('git', ['diff', '--name-only', ref])\n", expect: 'none' },
  { rule: 'command-injection-risk', name: 'does NOT fire on a member-access call (this.db.exec is SQLite)', src: 'this.db.exec(`SELECT * FROM t`)\n', expect: 'none' },

  { rule: 'dynamic-require-of-project-path', name: 'fires on a computed config path require', src: 'require(configPath)\n', expect: 'fires' },
  { rule: 'dynamic-require-of-project-path', name: 'fires on a computed config-path import()', src: "await import(path.join(root, 'config.js'))\n", expect: 'fires' },
  { rule: 'dynamic-require-of-project-path', name: 'does NOT fire on a literal require (near-miss)', src: "require('tailwindcss')\n", expect: 'none' },
  { rule: 'dynamic-require-of-project-path', name: 'does NOT fire on a computed but non-config specifier', src: 'require(someModule)\n', expect: 'none' },

  { rule: 'unescaped-html-interpolation', name: 'fires on an innerHTML sink with a member-access interpolation', src: 'el.innerHTML = `<p>${user.name}</p>`;\n', expect: 'fires' },
  { rule: 'unescaped-html-interpolation', name: 'does NOT fire on an escape-wrapped interpolation (near-miss)', src: 'el.innerHTML = `<p>${escapeHtml(user.name)}</p>`;\n', expect: 'none' },
  // The memos CVE-2022-4690 expression. memos itself interpolated a bare parameter
  // (`${keyword}`), which this rule deliberately does not read (card
  // a-parameter-interpolated-into-an-html-sink-is-reported); a member-access
  // substitution isolates the replace() flow pinned here.
  { rule: 'unescaped-html-interpolation', name: 'fires on a parameter a same-file caller passes unescaped (vulnerable highlighter)', src: 'function highlight(html: string, keyword: string): string {\n  return html.replace(keyword, `<mark>${keyword}</mark>`);\n}\nexport function highlightWithWord(html: string, keyword: string): void {\n  el.innerHTML = highlight(html, keyword);\n}\n', expect: 1 },
  { rule: 'unescaped-html-interpolation', name: 'does NOT fire when the caller escapes the argument first (fixed highlighter)', src: 'function highlight(html: string, keyword: string): string {\n  return html.replace(keyword, `<mark>${keyword}</mark>`);\n}\nexport function highlightWithWord(html: string, keyword: string): void {\n  keyword = escape(keyword);\n  el.innerHTML = highlight(html, keyword);\n}\n', expect: 'none' },
  { rule: 'unescaped-html-interpolation', name: 'does NOT fire when a recursive walker passes the escaped parameter through', src: 'const walk = (node: Element, keyword: string): void => {\n  node.innerHTML = `<mark>${keyword}</mark>`;\n  for (const c of Array.from(node.children)) walk(c, keyword);\n};\nexport const highlight = (el: Element, keyword: string): void => {\n  keyword = escape(keyword);\n  walk(el, keyword);\n};\n', expect: 'none' },
  { rule: 'unescaped-html-interpolation', name: 'fires when the recursive walker is called with an unescaped value', src: 'const walk = (node: Element, keyword: string): void => {\n  node.innerHTML = `<mark>${keyword}</mark>`;\n  for (const c of Array.from(node.children)) walk(c, keyword);\n};\nexport const highlight = (el: Element, keyword: string): void => {\n  walk(el, keyword);\n};\n', expect: 1 },
  { rule: 'unescaped-html-interpolation', name: 'does NOT fire on a loop variable holding a pre-built cell', src: 'export function renderRow(el: Element, cells: string[]): void {\n  let html = \'\';\n  for (const cell of cells) html += `<td>${cell}</td>`;\n  el.innerHTML = html;\n}\n', expect: 'none' },
  { rule: 'unescaped-html-interpolation', name: 'fires on an exported function parameter written to innerHTML', src: 'export function show(el: Element, title: string): void {\n  el.innerHTML = `<h1>${title}</h1>`;\n}\n', expect: 1 },
  { rule: 'unescaped-html-interpolation', name: 'does NOT fire on a callback, destructured or numeric parameter', src: 'export function list(el: Element, items: string[], { id }: { id: string }, count: number): void {\n  el.innerHTML = items.map((item) => `<li>${item}</li>`).join(\'\') + `<p id="${id}">${count}</p>`;\n}\n', expect: 'none' },
  { rule: 'unescaped-html-interpolation', name: 'does NOT fire on a parameter the function reassigns from DOMPurify.sanitize', src: 'export function show(el: Element, body: string): void {\n  body = DOMPurify.sanitize(body);\n  el.innerHTML = `<div>${body}</div>`;\n}\n', expect: 'none' },
  { rule: 'unescaped-html-interpolation', name: 'fires on a template passed as the replacement of replace() into innerHTML, and on the decoded nodeValue it replaces in', src: 'span.innerHTML = node.nodeValue?.replace(new RegExp(k, "g"), `<mark>${u.k}</mark>`) ?? "";\n', expect: 2 },
  { rule: 'unescaped-html-interpolation', name: 'does NOT follow the pattern argument of replace() (near-miss)', src: 'el.innerHTML = text.replace(`${pattern}`, "x");\n', expect: 'none' },
  { rule: 'unescaped-html-interpolation', name: 'does NOT fire on an escaped replacement (near-miss)', src: 'el.innerHTML = text.replace(re, `<mark>${escapeHtml(word)}</mark>`);\n', expect: 'none' },
  { rule: 'unescaped-html-interpolation', name: 'does NOT fire without a sink', src: 'const html = `<p>${user.name}</p>`;\n', expect: 'none' },
];

describe('Spec 68 security-defect rules', () => {
  it.each(CASES)('$rule: $name', async ({ rule, src, expect: want }) => {
    const { nu } = await parity(src, rule);
    if (want === 'fires') expect(nu.length).toBeGreaterThan(0);
    else if (want === 'none') expect(nu).toEqual([]);
    else expect(nu).toHaveLength(want);
  });
});
