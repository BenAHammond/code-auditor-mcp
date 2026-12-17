/**
 * Spec 68 §16 guard 1 (Amendment 1) — producer liveness.
 *
 * The four compile-time checks (§2.3 residue, §4 serializability, §3.1 single
 * producer) all pass over a `PRODUCERS` map whose `process` bodies throw. A
 * type-total map is not the same as a working one: a producer can be declared,
 * satisfy every mapped-type check, and still throw, return `undefined`, or
 * return a value of the wrong shape at runtime. TypeScript will not tell you
 * that. This test does.
 *
 * Every producer is run against a fixture of each format it declares; the
 * returned value must not throw, must not be `undefined`, and must match its
 * declared `FactShapes[K]` at the top level (an array for the array facts, a
 * `{ tables: [...] }` object for `resolution`, a `{ dropped: {...} }` object
 * for `migration-history`) and round-trip through JSON. A producer that throws,
 * returns undefined, or returns the wrong shape fails. It was written
 * red-first: before any producer was migrated in §3.2, all eight threw
 * "declared but not yet migrated" and the test read 0/8. Today all producers
 * are live, so the meter reads live continuously — the reversal deleted the
 * stubs, so there is no end-of-work moment where it flips green once.
 *
 * The corpus producer `resolution` is not a per-file producer: it is run
 * against complete (empty) upstream facts, not a parsed file.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';
import { parseFile } from '../languages/adapterBridge.js';
import { PRODUCERS, CORPUS_PRODUCERS, FACT_KINDS } from '../phase/producers.js';
import type { FactKind, FactShapes, ParsedFile, Format } from '../phase/types.js';

/** One fixture: a file path and its source. Path extension drives the adapter. */
type Fixture = { readonly path: string; readonly source: string };

/** A fixture per declared format. `typescript` and `javascript` are distinct
 *  grammars only in the format name; both parse via the tree-sitter loader. */
const FIXTURES: Record<Format, Fixture> = {
  typescript: {
    path: '/fixture/sample.ts',
    source: [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      'export class User {',
      '  id = 0;',
      '}',
      '',
    ].join('\n'),
  },
  tsx: {
    path: '/fixture/sample.tsx',
    source: [
      'export function Button({ label }: { label: string }) {',
      '  return <button>{label}</button>;',
      '}',
      '',
    ].join('\n'),
  },
  javascript: {
    path: '/fixture/sample.js',
    source: [
      'export function greet(name) {',
      '  return "hi " + name;',
      '}',
      '',
    ].join('\n'),
  },
  go: {
    path: '/fixture/sample.go',
    source: [
      'package main',
      '',
      'import "fmt"',
      '',
      'func main() {',
      '  fmt.Println("hello")',
      '}',
      '',
    ].join('\n'),
  },
  lua: {
    path: '/fixture/sample.lua',
    source: [
      'local _, ns = ...',
      'function ns.greet(name)',
      '  if name == nil then return "hi there" end',
      '  return "hi " .. name',
      'end',
      'local util = require("lib.util")',
      'local M = {}',
      'function M.add(a, b) return util.sum(a, b) end',
      'return M',
      '',
    ].join('\n'),
  },
  css: {
    path: '/fixture/sample.css',
    source: ['.button { color: red; }', ''].join('\n'),
  },
  scss: {
    path: '/fixture/sample.scss',
    source: ['$color: red;', '.button { color: $color; }', ''].join('\n'),
  },
  json: {
    path: '/fixture/sample.json',
    source: ['{', '  "users": {', '    "type": "object",',
      '    "properties": { "id": { "type": "integer" } }',
      '  }', '}', ''].join('\n'),
  },
  sql: {
    path: '/fixture/sample.sql',
    source: ['CREATE TABLE users (id INTEGER PRIMARY KEY);', ''].join('\n'),
  },
  markup: {
    path: '/fixture/sample.astro',
    source: [
      '<div class="foo">hello</div>',
      '<style>',
      '  .foo { color: red; }',
      '</style>',
      '',
    ].join('\n'),
  },
};

/**
 * The fact kinds whose top-level shape is an object, not an array: the corpus-
 * derived facts each reduce to a single per-corpus value (`resolution` →
 * `{ tables }`, `migration-history` → `{ dropped }`, `reachability` →
 * `{ importersOf, packageEntryPoints }`, `call-graph` → `{ functions, callEdges }`,
 * `coverage` → `{ measuredCount, entries }`, `receiver-provenance` →
 * `{ files, unresolvedImports }`).
 */
const OBJECT_FACTS: ReadonlySet<FactKind> = new Set<FactKind>([
  'resolution',
  'migration-history',
  'reachability',
  'call-graph',
  'coverage',
  'test-functions',
  'receiver-provenance',
]);

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** Build a `ParsedFile` for a fixture — the only place an AST is allowed to live. */
function parsedFileFor(fixture: Fixture): ParsedFile {
  // `sql` and `markup` are the text-only formats: no grammar, no adapter, no
  // AST. Their producers (`ddl-declarations.sql`, `style-declarations.markup`)
  // read `.source`/`.file` alone.
  const format = formatFor(fixture.path);
  if (format === 'sql' || format === 'markup') {
    return { file: fixture.path, format, source: fixture.source };
  }
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(fixture.path);
  expect(adapter, `no adapter resolves ${fixture.path}`).not.toBeNull();
  const ast = parseFile(fixture.path, fixture.source);
  expect(ast, `fixture ${fixture.path} failed to parse`).not.toBeNull();
  return {
    file: fixture.path,
    format: formatFor(fixture.path),
    source: fixture.source,
    ast: ast!,
    adapter: adapter!,
  };
}

/** The format a fixture path declares (inverse of the FIXTURES key). */
function formatFor(path: string): Format {
  if (path.endsWith('.tsx')) return 'tsx';
  if (path.endsWith('.js')) return 'javascript';
  if (path.endsWith('.go')) return 'go';
  if (path.endsWith('.lua')) return 'lua';
  if (path.endsWith('.css')) return 'css';
  if (path.endsWith('.scss')) return 'scss';
  if (path.endsWith('.json')) return 'json';
  if (path.endsWith('.sql')) return 'sql';
  if (path.endsWith('.astro')) return 'markup';
  return 'typescript';
}

/** Assert a returned value matches the declared top-level shape and is serializable. */
function assertShape(kind: FactKind, value: unknown): void {
  expect(value, `producer for ${kind} returned undefined`).not.toBeUndefined();
  if (OBJECT_FACTS.has(kind)) {
    expect(value, `producer for ${kind} must return an object`).toBeTypeOf('object');
    if (kind === 'resolution') {
      const catalog = value as FactShapes['resolution'];
      expect(Array.isArray(catalog.tables), `producer for ${kind} must expose .tables array`).toBe(true);
      expect(catalog.aliases, `producer for ${kind} must expose .aliases object`).toBeTypeOf('object');
    } else if (kind === 'migration-history') {
      const history = value as FactShapes['migration-history'];
      expect(history.dropped, `producer for ${kind} must expose .dropped object`).toBeTypeOf('object');
    } else if (kind === 'call-graph') {
      const graph = value as FactShapes['call-graph'];
      expect(Array.isArray(graph.functions), `producer for ${kind} must expose .functions array`).toBe(true);
      expect(Array.isArray(graph.callEdges), `producer for ${kind} must expose .callEdges array`).toBe(true);
    } else if (kind === 'coverage') {
      const coverage = value as FactShapes['coverage'];
      expect(typeof coverage.measuredCount, `producer for ${kind} must expose a numeric .measuredCount`).toBe('number');
      expect(Array.isArray(coverage.entries), `producer for ${kind} must expose .entries array`).toBe(true);
    } else if (kind === 'test-functions') {
      const tf = value as FactShapes['test-functions'];
      expect(Array.isArray(tf.files), `producer for ${kind} must expose .files array`).toBe(true);
      expect(Array.isArray(tf.functions), `producer for ${kind} must expose .functions array`).toBe(true);
    } else if (kind === 'receiver-provenance') {
      const rp = value as FactShapes['receiver-provenance'];
      expect(Array.isArray(rp.files), `producer for ${kind} must expose .files array`).toBe(true);
      expect(Array.isArray(rp.unresolvedImports), `producer for ${kind} must expose .unresolvedImports array`).toBe(true);
    }
  } else {
    expect(Array.isArray(value), `producer for ${kind} must return an array`).toBe(true);
    for (const element of value as unknown[]) {
      expect(element, `producer for ${kind} emitted a null element`).not.toBeNull();
      expect(typeof element, `producer for ${kind} emitted a non-object element`).toBe('object');
    }
  }
  // §4 serializability, exercised at runtime: a tree-sitter node or a function
  // cannot round-trip through JSON.
  expect(() => JSON.stringify(value), `producer for ${kind} returned a non-serializable value`).not.toThrow();
}

describe('Spec 68 §16 guard 1 — producer liveness (Amendment 1)', () => {
  it('every producer is declared for a known fact kind', () => {
    // The count is derived from FACT_KINDS (compile-time-pinned to FactKind via
    // `satisfies Record<FactKind, true>`), not a hand-maintained literal — it
    // widens with the vocabulary instead of being edited by hand. The kind count
    // is the file-kind count (PRODUCERS) plus the corpus-kind count
    // (CORPUS_PRODUCERS), so it matches FACT_KINDS only when every kind is
    // produced exactly once across the two maps.
    expect(Object.keys(PRODUCERS).length + Object.keys(CORPUS_PRODUCERS).length).toBe(
      Object.keys(FACT_KINDS).length,
    );
  });

  // File producers: one (kind, format) entry each, run against its format's
  // fixture. A format that cannot supply a kind is absent from the map, so the
  // entry count is the supplied (kind, format) pairs, not kind × all formats.
  for (const [kind, formatMap] of Object.entries(PRODUCERS)) {
    for (const [format, producer] of Object.entries(formatMap)) {
      it(`file producer "${producer.id}" produces a live ${producer.produces} from a ${format} file`, () => {
        const parsed = parsedFileFor(FIXTURES[format as Format]);
        try {
          const value = (producer as { process(f: ParsedFile): unknown }).process(parsed);
          assertShape(producer.produces, value);
        } finally {
          parsed.ast?.dispose?.();
        }
      });
    }
  }

  for (const [id, producer] of Object.entries(CORPUS_PRODUCERS)) {
    it(`corpus producer "${id}" produces a live ${producer.produces} from empty upstream facts`, () => {
      const upstream = {} as Record<string, unknown>;
      for (const need of producer.needs) {
        // An upstream fact's empty value matches its top-level shape: an array
        // fact is `[]`, an object fact is its empty object. `receiver-provenance`
        // is the one object fact another corpus producer consumes as a `need`
        // (`query-sites`), so it must feed `{ files, unresolvedImports }`, not `[]`.
        upstream[need] = need === 'receiver-provenance' ? { files: [], unresolvedImports: [] } : [];
      }
      const value = (producer as { process(f: Record<string, unknown>): unknown }).process(upstream);
      assertShape(producer.produces, value);
    });
  }
});
