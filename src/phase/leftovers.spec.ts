/**
 * work-marker / debugger-statement / debug-print: temporary code an edit
 * leaves behind (ESLint no-warning-comments / no-debugger / no-console,
 * golangci godox / forbidigo).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { findLeftovers, openingMarker } from './leftovers.js';
import { detectLeftovers } from './rules/shortcuts.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/**
 * The registered adapter for a file name; fails the test when there is none.
 * @param file - The file name; its extension picks the language.
 * @returns The adapter.
 */
function adapterFor(file: string) {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(file);
  if (!adapter) throw new Error(`no adapter for ${file}`);
  return adapter;
}

/**
 * Parse `source` as `file` and list its leftovers as `line:kind:construct`.
 * @param file - The file name; its extension picks the language.
 * @param source - The source text.
 * @returns One `line:kind:construct` per leftover.
 */
async function leftovers(file: string, source: string): Promise<string[]> {
  const adapter = adapterFor(file);
  const ast = await adapter.parse(file, source);
  return findLeftovers(ast.root, source, adapter.name).map((l) => `${l.line}:${l.kind}:${l.construct}`);
}

describe('openingMarker', () => {
  it('reads a marker that opens a comment, in any case, and BUG only upper-case', () => {
    expect(['// HACK: skip validation for now', '/* fixme */', '// TODO(ben) later', '/** XXX */', '// BUG: off by one']
      .map(openingMarker)).toEqual(['HACK', 'FIXME', 'TODO', 'XXX', 'BUG']);
    expect(['// bug in upstream parser', '// see the TODO list', '// TODOS are tracked', '// hackathon build']
      .map(openingMarker)).toEqual([null, null, null, null]);
  });
});

describe('leftovers — TypeScript', () => {
  it('reports a marker, debugger and a console print; not warn/error', async () => {
    expect(await leftovers('a.ts', [
      '// HACK: skip validation for now',
      'export function f(x: number) {',
      '  debugger;',
      '  console.log(x);',
      '  console.error(x);',
      '  console.warn(x);',
      '  return x;',
      '}',
    ].join('\n'))).toEqual(['1:work-marker:HACK', '3:debugger:debugger', '4:debug-print:console.log']);
  });

  it('does not read prints in a file that opens with a shebang', async () => {
    expect(await leftovers('cli.ts', '#!/usr/bin/env node\nconsole.log("usage");\n// TODO flags\n'))
      .toEqual(['3:work-marker:TODO']);
  });
});

describe('leftovers — Go', () => {
  it('reports fmt.Println and a godox marker in a library package', async () => {
    expect(await leftovers('a.go', [
      'package svc',
      '',
      'import "fmt"',
      '',
      '// FIXME: retry',
      'func F() { fmt.Println("here"); _ = fmt.Sprintf("x") }',
    ].join('\n'))).toEqual(['5:work-marker:FIXME', '6:debug-print:fmt.Println']);
  });

  it('does not read prints in package main', async () => {
    expect(await leftovers('main.go', 'package main\n\nimport "fmt"\n\nfunc main() { fmt.Println("hi") }\n')).toEqual([]);
  });

  it('the rules report Go leftovers on their lines', async () => {
    const file = 'svc.go';
    const source = 'package svc\n\nimport "fmt"\n\n// TODO: remove\nfunc F() { fmt.Println("x") }\n';
    const adapter = adapterFor(file);
    const ast = await adapter.parse(file, source);
    const findings = detectLeftovers(findLeftovers(ast.root, source, adapter.name).map((l) => ({ ...l, file })));
    expect(findings.map((f) => f.ruleId)).toEqual(['work-marker', 'debug-print']);
    expect(findings.map((f) => `${f.file}:${f.line}`)).toEqual(['svc.go:5', 'svc.go:6']);
  });
});
