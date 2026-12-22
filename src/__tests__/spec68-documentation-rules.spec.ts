/**
 * Spec 68 §3.2 — the five migrated documentation rules, asserted directly.
 *
 * The parity spec this replaces (`spec68-documentation-parity.spec.ts`) ran the
 * legacy `UniversalDocumentationAnalyzer` as the "expected" side and the phase
 * slice as the "actual" side, asserting the identity multiset was equal. When
 * the legacy analyzer was deleted (§15), the parity spec's expected side
 * vanished with it and the spec was removed. The behavior it pinned did not go
 * away — it moved into `phase/rules/documentation.ts`. This spec re-pins that
 * behavior against the live slice (`runDocumentationSlice`), asserting each of
 * the five rules fires (or stays silent) on a fixture designed to isolate its
 * gate, checking `ruleId`, `severity`, and the target symbol rather than the
 * dead analyzer's output.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { runDocumentationSlice } from '../phase/runner.js';
import { documentationRules } from '../phase/rules/documentation.js';
import type { Finding } from '../phase/types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const adapter = LanguageRegistry.getInstance().getAdapterForFile('parity.ts');
  if (!adapter) throw new Error('TypeScript adapter not registered');
}, 30_000);

const of = (findings: Finding[], ruleId: string): Finding[] =>
  findings.filter((f) => f.ruleId === ruleId);

async function run(source: string): Promise<Finding[]> {
  return runDocumentationSlice([{ path: 'parity.ts', content: source }], {
    exemptPatterns: [],
    docsMinLines: 1,
  });
}

describe('Spec 68 documentation rules (live phase slice)', () => {
  it('registers the five migrated documentation rules and value-documentation', () => {
    expect(documentationRules.map((r) => r.id)).toEqual([
      'function-documentation',
      'parameter-documentation',
      'return-documentation',
      'class-documentation',
      'method-documentation',
      'value-documentation',
    ]);
  });

  it('function-documentation fires on an exported function with no doc', async () => {
    const fs = await run('export function foo() {\n  return 1;\n}\n');
    const rule = of(fs, 'function-documentation');
    expect(rule.length).toBeGreaterThan(0);
    for (const f of rule) {
      expect(f.severity).toBe('high');
      expect(f.file).toBe('parity.ts');
      expect(f.symbol).toBe('foo');
    }
  });

  it('parameter-documentation fires on a substantive doc missing @param', async () => {
    const fs = await run('/**\n * Does the thing.\n */\nexport function greet(name: string): string {\n  return name;\n}\n');
    const rule = of(fs, 'parameter-documentation');
    expect(rule.length).toBeGreaterThan(0);
    for (const f of rule) {
      expect(f.severity).toBe('high');
      expect(f.symbol).toBe('greet');
    }
  });

  it('return-documentation fires on a substantive doc missing @returns', async () => {
    const fs = await run('/**\n * Computes the result.\n */\nexport function compute(): number {\n  return 1;\n}\n');
    const rule = of(fs, 'return-documentation');
    expect(rule.length).toBeGreaterThan(0);
    for (const f of rule) {
      expect(f.severity).toBe('high');
      expect(f.symbol).toBe('compute');
    }
  });

  it('class-documentation fires on an exported class with no doc', async () => {
    const fs = await run('export class Widget {\n  x() {}\n}\n');
    const rule = of(fs, 'class-documentation');
    expect(rule.length).toBeGreaterThan(0);
    for (const f of rule) {
      expect(f.severity).toBe('high');
      expect(f.symbol).toBe('Widget');
    }
  });

  it('method-documentation fires on a public method of an exported class', async () => {
    const fs = await run('export class Widget {\n  render() {\n    return 1;\n  }\n}\n');
    const rule = of(fs, 'method-documentation');
    expect(rule.length).toBeGreaterThan(0);
    for (const f of rule) {
      expect(f.severity).toBe('high');
      expect(f.symbol).toBe('Widget.render');
    }
  });

  it('skips anonymous callbacks and non-exported symbols at public scope', async () => {
    // The anonymous callback (`cb`) and the non-exported `helper` are both
    // skipped at scope 'public'; only the exported `top` (undocumented) fires.
    const fs = await run(
      [
        'export function top() {',
        '  const cb = () => 1;',
        '  return cb();',
        '}',
        'function helper() { return 1; }',
      ].join('\n'),
    );
    const rule = of(fs, 'function-documentation');
    expect(rule).toHaveLength(1);
    expect(rule[0].symbol).toBe('top');
  });

  it('applies the docsMinLines floor to non-exported functions only (K8)', async () => {
    // scope 'all' makes unexported functions candidates; docsMinLines 5 (the
    // default) then floors only the unexported ones. An exported one-line
    // function is flagged at any length; an unexported one-line function under
    // the same config is not.
    const fs = await runDocumentationSlice(
      [
        {
          path: 'parity.ts',
          content: [
            'export function exported() { return 1; }',
            'function internal() { return 1; }',
          ].join('\n'),
        },
      ],
      { exemptPatterns: [], scope: 'all', docsMinLines: 5 },
    );
    const rule = of(fs, 'function-documentation');
    expect(rule.map((f) => f.symbol)).toEqual(['exported']);
  });
});

describe('{@inheritDoc} (TSDoc)', () => {
  const IFACE = '/** Reads notes. */\nexport interface Notes {\n  /**\n   * The note for a call.\n   * @param call - The call.\n   * @param lang - Its language.\n   * @returns The note, or null.\n   */\n  noteFor(call: string, lang: string): string | null;\n}\n\n';
  const impl = (ref: string) => `/** Notes from a table. */\nexport class TableNotes implements Notes {\n  /** {@inheritDoc ${ref}} */\n  noteFor(call: string, lang: string): string | null {\n    return call + lang;\n  }\n}\n`;
  const tagFindings = (fs: Finding[]) => fs.filter((f) => f.symbol === 'noteFor' && /^(parameter|return)-documentation$/.test(f.ruleId));

  it('a method whose doc inherits a fully tagged interface method is documented', async () => {
    expect(tagFindings(await run(IFACE + impl('Notes.noteFor')))).toEqual([]);
  });

  it('an unresolved reference is judged as written and named in the message', async () => {
    const fs = tagFindings(await run(IFACE + impl('Missing.noteFor')));
    expect(fs.map((f) => f.ruleId).sort()).toEqual(['parameter-documentation', 'return-documentation']);
    for (const f of fs) expect(f.message).toContain('{@inheritDoc Missing.noteFor}');
  });
});

describe('value-documentation (TypeScript exported values)', () => {
  it('reports an exported constant with no JSDoc', async () => {
    const fs = await run('export const DEFAULT_TIMEOUT_MS = 5000;\n');
    expect(of(fs, 'value-documentation').map((f) => f.symbol)).toEqual(['DEFAULT_TIMEOUT_MS']);
  });

  it('a JSDoc comment documents it', async () => {
    const fs = await run('/** How long a request may wait, in milliseconds. */\nexport const DEFAULT_TIMEOUT_MS = 5000;\n');
    expect(of(fs, 'value-documentation')).toEqual([]);
  });

  it('an exported arrow or function expression is a function, not a value', async () => {
    const fs = await run('export const f = () => 1;\nexport const g = function () { return 2; };\n');
    expect(of(fs, 'value-documentation')).toEqual([]);
  });

  it('a name listed in export { } is judged by its declaration', async () => {
    const fs = await run('/** Documented where declared. */\nconst A = 1;\nconst B = 2;\nconst h = () => 3;\nexport { A, B, h };\n');
    expect(of(fs, 'value-documentation').map((f) => f.symbol)).toEqual(['B']);
  });

  it('an unexported constant is not judged', async () => {
    const fs = await run('const internal = 1;\nexport function use() { return internal; }\n');
    expect(of(fs, 'value-documentation')).toEqual([]);
  });
});
