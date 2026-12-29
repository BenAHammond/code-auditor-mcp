/**
 * The import reader the DB-driven import-form miner calls on a file known by path and text:
 * its comments and multi-line strings are text, never imports, in every language it parses,
 * and a file of any size is read without exhausting the stack.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';
import { parseSourceImports } from '../../languages/readers/importStatements.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('parseSourceImports', () => {
  it('reads no import from a Go raw string', () => {
    expect(parseSourceImports('g.go', 'package x\n\nconst tpl = `\nimport a from "raw-go"\n`\n')).toEqual([]);
  });

  // A spread of a node's children into a call overflowed the stack near 100k elements.
  it('reads a file holding a 130k-element array', () => {
    const data = `export const data = [${Array.from({ length: 130_000 }, (_, i) => i % 10).join(',')}];\n`;
    expect(parseSourceImports('data.ts', `import { join } from 'node:path';\n${data}`)).toEqual([
      { source: 'node:path', localNames: ['join'], form: 'named', line: 1 },
    ]);
  });
});
