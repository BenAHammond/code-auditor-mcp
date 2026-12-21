/**
 * go/doc's comment attachment as the Go `declaration-docs` reader reads it.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../index.js';
import { TreeSitterGoAdapter } from './GoAdapter.js';
import { extractGoDeclarationDocs, countGoDeclarations, goCommentText } from './declarationDocs.js';
import type { AST } from '../types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

const adapter = new TreeSitterGoAdapter();

async function goFile(source: string): Promise<{ file: string; source: string; ast: AST }> {
  const ast = await adapter.parse('/p/x.go', source);
  return { file: '/p/x.go', source, ast };
}

/** Each declaration's Go keyword (`const`, `var`, `func`…), doc and group flag. */
async function docs(source: string): Promise<Record<string, { kind: string; doc: string | null; groupDoc: boolean }>> {
  const out: Record<string, { kind: string; doc: string | null; groupDoc: boolean }> = {};
  for (const d of extractGoDeclarationDocs(await goFile(source))) out[d.name] = { kind: d.noun, doc: d.doc, groupDoc: d.groupDoc };
  return out;
}

describe('goCommentText (ast.CommentGroup.Text)', () => {
  it('drops markers, the first space, and directive lines', () => {
    expect(goCommentText(['// Lookup finds it.', '//nolint:errcheck', '//  indented'])).toBe('Lookup finds it.\n indented');
    expect(goCommentText(['//go:generate stringer'])).toBe('');
    expect(goCommentText(['/* Block\n   text */'])).toBe(' Block\n   text');
  });
});

describe('extractGoDeclarationDocs', () => {
  it('attaches the comment group directly above, never one separated by a blank line or trailing code', async () => {
    const d = await docs('package p\n\n// Near is documented.\nfunc Near() {}\n\n// Far is not.\n\nfunc Far() {}\n\nvar X = 1 // trailing\nfunc After() {}\n');
    expect(d.Near.doc).toBe('Near is documented.');
    expect(d.Far.doc).toBeNull();
    expect(d.After.doc).toBeNull();
  });

  it('a value or type spec uses its own comment, else its group\'s', async () => {
    const d = await docs('package p\n\n// Limits bound requests.\nconst (\n\t// Max is the ceiling.\n\tMax = 10\n\tMin = 1\n)\n\nvar (\n\tA = 1\n)\n');
    expect(d.Max).toEqual({ kind: 'const', doc: 'Max is the ceiling.', groupDoc: true });
    expect(d.Min).toEqual({ kind: 'const', doc: 'Limits bound requests.', groupDoc: true });
    expect(d.A).toEqual({ kind: 'var', doc: null, groupDoc: false });
  });

  it('records interfaces, named types and aliases with their kind, and a method\'s receiver', async () => {
    const file = await goFile('package p\n\ntype S interface{ Get() int }\ntype N int\ntype A = int\nfunc (s *S) M() {}\n');
    const facts = extractGoDeclarationDocs(file);
    expect(facts.map((f) => [f.name, f.kind, f.typeKind ?? f.receiver ?? ''])).toEqual([
      ['S', 'type', 'interface'], ['N', 'type', 'other'], ['A', 'type', 'other'], ['M', 'method', 'S'],
    ]);
    expect(countGoDeclarations(file)).toBe(facts.length);
  });
});
