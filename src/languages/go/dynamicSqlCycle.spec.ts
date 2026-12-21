/**
 * The Go dynamic-SQL walk follows a call's SQL argument variable to every value
 * assigned to it. A variable reassigned from a call that takes it
 * (`query = strings.ReplaceAll(query, …)`) names that call among its own
 * values; the walk used to follow it forever and overflow the stack, and the
 * data-access reader then dropped the file's facts. In-memory sources.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../index.js';
import { getParser } from '../tree-sitter/parser.js';
import { toASTNode } from '../tree-sitter/converter.js';
import { TreeSitterGoAdapter } from './GoAdapter.js';

const adapter = new TreeSitterGoAdapter();

/** The `db.Query(...)` call in a small Go function whose body is `body`. */
function queryCall(body: string) {
  const source = `package p

import (
\t"database/sql"
\t"strings"
)

func Run(db *sql.DB, col string) error {
${body}
\t_, err := db.Query(query)
\treturn err
}
`;
  const tree = getParser('go', false).parse(source);
  const call = tree?.rootNode.descendantsOfType('call_expression').find((c) => c.text.startsWith('db.Query'));
  if (!call) throw new Error('fixture has no db.Query call');
  return { node: toASTNode(call, undefined, 'go'), source };
}

describe('Go dynamic-SQL walk over a self-referencing reassignment', () => {
  beforeAll(async () => {
    initializeLanguages();
    await initParsers();
  });

  it('ends, and a literal rewritten by a call is not dynamic', () => {
    const { node, source } = queryCall(`\tquery := "SELECT id FROM t"\n\tquery = strings.ReplaceAll(query, "t", "u")`);
    expect(adapter.isDynamicStringConstruction(node)).toBe(false);
    expect(adapter.getDynamicParts(node, source)).toEqual([]);
  });

  it('still reports a concatenation that the call then rewrites', () => {
    const { node, source } = queryCall(`\tquery := "SELECT id FROM t ORDER BY " + col\n\tquery = strings.TrimSpace(query)`);
    expect(adapter.isDynamicStringConstruction(node)).toBe(true);
    expect(adapter.getDynamicParts(node, source).map((p) => p.text.trim())).toContain('col');
  });

  it('ends on a chain of rewrites that each take the variable', () => {
    const { node } = queryCall(`\tquery := "SELECT id FROM t"\n\tquery = strings.TrimSpace(query)\n\tquery = strings.ReplaceAll(query, "t", "u")\n\tquery = strings.ToLower(query)`);
    expect(adapter.isDynamicStringConstruction(node)).toBe(false);
  });
});
