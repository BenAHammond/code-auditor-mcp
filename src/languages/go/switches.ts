/**
 * Spec 68 §9 — the `switches` producer.
 *
 * Re-homes the former Go subprocess's switch-size extraction (the
 * `analyzeSwitchSize` walk) as a plain-data fact. It walks the tree-sitter Go
 * AST for `expression_switch_statement` / `type_switch_statement` nodes and
 * projects each one's case-clause count:
 *
 *   - `caseCount` counts `expression_case` + `default_case` (expression switch)
 *     or `type_case` + `default_case` (type switch) — the Go binary iterates
 *     `Body.List`, where a `default:` clause is a `*ast.CaseClause` too, so the
 *     `default` arm is included in the count;
 *   - `line` is the `switch` keyword's 1-based line (`node.Pos().Line`);
 *   - `kind` distinguishes the two messages (`switch` vs `type-switch`).
 *
 * The walk is whole-file (nested switches are each inspected independently,
 * matching the Go binary's `ast.Inspect`). The tree dies with the file;
 * `switch-size` reads only this data.
 */

import type { SwitchFact } from '../../facts/shapes.js';
import type { AST } from '../types.js';
import { walkAST } from '../adapterBridge.js';

/**
 * Extract every switch/type-switch statement from one parsed Go file.
 *
 * @param file - The parsed Go file whose switches are projected.
 * @returns One `SwitchFact` per switch (case count, kind, line).
 */
export function extractGoSwitches(file: { readonly file: string; readonly source: string; readonly ast: AST }): SwitchFact[] {
  const out: SwitchFact[] = [];
  walkAST(file.ast.root, (node) => {
    let kind: SwitchFact['kind'];
    if (node.type === 'expression_switch_statement') kind = 'switch';
    else if (node.type === 'type_switch_statement') kind = 'type-switch';
    else return;

    const clauses = node.type === 'expression_switch_statement'
      ? ['expression_case', 'default_case']
      : ['type_case', 'default_case'];
    let caseCount = 0;
    for (const child of node.children ?? []) {
      if (child.type === clauses[0] || child.type === clauses[1]) caseCount++;
    }
    out.push({ file: file.file, line: node.location.start.line, caseCount, kind });
  });
  return out;
}
