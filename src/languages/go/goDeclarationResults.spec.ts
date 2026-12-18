/**
 * goDeclarationResults judges each helper's results once per file. Generated
 * protobuf Go (many message types, each with the same accessor names, calling
 * each other's accessors) re-judged every accessor at every call: 20 types took
 * 1.4 s, 40 took 12 s, 80 took 95 s, and memos' user_service.pb.go never
 * finished. Now 60 types take well under a second; the suite's test timeout
 * fails this test if the blow-up returns.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { initializeLanguages, initParsers } from '../index.js';
import { getParser } from '../tree-sitter/parser.js';
import { goDeclarationResults } from './goSqlSafety.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** `n` message types shaped like generated protobuf accessors. */
function accessorFile(n: number): string {
  let src = 'package api\n\n';
  for (let i = 0; i < n; i++) {
    const next = `T${(i + 1) % n}`;
    src += `type T${i} struct { Name string; Child *${next} }\n`;
    src += `func (x *T${i}) GetName() string { if x != nil { return x.Name }; return "" }\n`;
    src += `func (x *T${i}) GetChild() *${next} { if x != nil { return x.Child }; return nil }\n`;
    src += `func (x *T${i}) Label() string { return x.GetChild().GetName() + x.GetName() }\n`;
    src += `func (x *T${i}) Path() string { return x.GetChild().Label() + "/" + x.Label() }\n\n`;
  }
  return src;
}

describe('goDeclarationResults on generated accessors', () => {
  it('judges 60 types of chained accessors in linear-ish time, with the same verdict', () => {
    const tree = getParser('go').parse(accessorFile(60));
    try {
      const results = goDeclarationResults(tree.rootNode as never);
      // `Path()` is value-free given every type's Name field: each accessor reads only fields.
      const names = Array.from({ length: 60 }, (_, i) => `T${i}.Name=`).sort();
      expect(results.get('Path')).toEqual([names]);
    } finally {
      tree.delete();
    }
  });
});
