/**
 * Go's own dynamic-SQL reader: the `dynamicSql` hook of Go's vocabulary
 * (../vocabulary.ts), which readers/dynamicSqlCandidates.ts hands each Go file.
 */
import { goDynamicSqlCall } from './goSqlSafety.js';
import { GO_DATA_ACCESS } from './dataAccessSyntax.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { dynamicSqlCandidate, type DynamicSqlCandidate, type InjectionCheckContext } from '../readers/dynamicSqlCandidates.js';

/**
 * Go's dynamic-SQL candidates, from the AST: every database call whose SQL
 * argument is built from a value not proven safe (see goDynamicSqlCall),
 * except one under a reviewed gosec suppression (`#nosec G202 -- why`).
 *
 * @param ctx - The file's parse, adapter, source, and the per-file symbol ordinals.
 * @returns One candidate per such call, in walk order; empty when none.
 */
export function collectGoDynamicSqlCandidates(ctx: InjectionCheckContext): DynamicSqlCandidate[] {
  const { ast, adapter } = ctx;
  const out: DynamicSqlCandidate[] = [];
  let lines: string[] | undefined;
  for (const call of adapter.findNodes(ast, { custom: (n) => adapter.callTarget(n) !== null })) {
    const site = goDynamicSqlCall(getRawNode(call));
    if (!site) continue;
    if (GO_DATA_ACCESS.reviewedSqlSplice([call], lines ??= ctx.sourceCode.split('\n'))) continue;
    // tree-sitter positions are 0-based; findings are 1-based.
    const at = site.method.startPosition;
    const candidate = dynamicSqlCandidate(ctx, call, { line: at.row + 1, column: at.column + 1 });
    const withUnproven = site.unproven.length > 0 ? { ...candidate, unproven: site.unproven } : candidate;
    out.push(site.siblingConstants.length > 0 ? { ...withUnproven, siblingConstants: site.siblingConstants } : withUnproven);
  }
  return out;
}
