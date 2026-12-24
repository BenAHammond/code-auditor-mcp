/**
 * Spec 69 R2 — the schema-code query-shape rule that is a pure reduction over
 * the `query-sites` fact: `too-many-queries`.
 *
 * The legacy `checkQueryPatterns` walked `adapter.extractFunctions`, resolved
 * each `FunctionInfo` back to its node, took the full node text, and counted
 * query call sites with `countQueries`. Because `extractFunctions` returns the
 * full set — nested closures included — a closure's sites were counted in the
 * closure and again in every function whose text encloses it. The `query-sites`
 * producer fixes that by extracting each site once and attributing it to its
 * innermost enclosing function; the rule re-homes only the *classification* half:
 * group sites by enclosing-function coordinate, count, apply the
 * `maxQueriesPerFunction` ceiling, and the finding construction. (No test-file
 * skip: tests are decided by `excludePaths` alone.) A site outside any function (top-level) carries a null
 * coordinate and is never counted — matching the legacy walk, which only ever
 * examined functions.
 *
 * The rule never reaches a tree, adapter, or source string.
 */

import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, ThresholdValues } from '../types.js';
import type { QuerySiteFact } from '../../facts/sql.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { DEFAULT_MAX_QUERIES_PER_FUNCTION } from '../../core/queryLimits.js';

const META = RULE_REGISTRY['too-many-queries'];

/** The declaration for the one query-site-servable schema rule. */
const TOO_MANY_QUERIES_NEEDS = declareNeeds({
  typescript: { reads: ['query-sites'] },
  go: { reads: ['query-sites'] },
  lua: { unsupported: true },
});
type TooManyQueriesNeeds = typeof TOO_MANY_QUERIES_NEEDS;

/** Stable key for a site's enclosing function: file + start coordinate. */
function functionKey(site: QuerySiteFact): string {
  return `${site.file}:${site.functionLine}:${site.functionColumn}`;
}

/** Display label for a site's enclosing function: name, else a coordinate. */
function functionLabel(site: QuerySiteFact): string {
  return site.functionName ?? `fn:${site.functionLine}:${site.functionColumn}`;
}

/** `3, 5 and 9`: the distinct lines, in order. */
function listLines(lines: readonly number[]): string {
  const sorted = [...new Set(lines)].sort((a, b) => a - b).map(String);
  return sorted.length <= 1 ? sorted.join('') : `${sorted.slice(0, -1).join(', ')} and ${sorted[sorted.length - 1]}`;
}

/** What to do with a function that issues too many queries. */
function tooManyQueriesFix(label: string): string {
  return `Split '${label}' by step: move each group of statements (a lookup, a write) into its own named function, ` +
    'so this one reads as the sequence of steps; if they must share one transaction, pass the transaction to them. ' +
    'Statements that fetch rows the next one needs can often become one query with a join. ' +
    'If the function is already one coherent unit, dismiss this finding with that reason ' +
    '(`code-audit dismiss <fingerprint> --reason "…"`).';
}

/** Re-homes `checkQueryPatterns` over the `query-sites` fact. */
function detectTooManyQueries(facts: readonly QuerySiteFact[], thresholds: ThresholdValues): Finding[] {
  // Resolve the ceiling once — the message must never print "undefined". Falls
  // back to the schema analyzer's one default when unset.
  const maxQueries = typeof thresholds['maxQueriesPerFunction'] === 'number'
    ? thresholds['maxQueriesPerFunction']
    : DEFAULT_MAX_QUERIES_PER_FUNCTION;

  // Group query sites by enclosing-function identity. A site's count toward a
  // function is the number of sites whose enclosing function is that function —
  // a relation, which cannot double-count a nested closure by construction.
  const byFunction = new Map<string, { label: string; file: string; line: number; column: number; count: number; siteLines: number[] }>();
  for (const site of facts) {
    if (site.functionLine === null || site.functionColumn === null) continue; // top-level: not a function
    const key = functionKey(site);
    let entry = byFunction.get(key);
    if (!entry) {
      entry = {
        label: functionLabel(site),
        file: site.file,
        line: site.functionLine,
        column: site.functionColumn,
        count: 0,
        siteLines: [],
      };
      byFunction.set(key, entry);
    }
    entry.count++;
    entry.siteLines.push(site.line);
  }

  const findings: Finding[] = [];
  for (const entry of byFunction.values()) {
    if (entry.count <= maxQueries) continue;
    findings.push({
      ruleId: 'too-many-queries',
      severity: 'high',
      message: `Function '${entry.label}' has ${entry.count} queries, exceeding the maximum of ${maxQueries}` +
        ` (lines ${listLines(entry.siteLines)}).`,
      suggestion: tooManyQueriesFix(entry.label),
      file: entry.file,
      line: entry.line,
      column: entry.column,
      symbol: entry.label,
    });
  }
  return findings;
}

const tooManyQueries: RuleDefinition<TooManyQueriesNeeds> = {
  id: 'too-many-queries',
  analyzer: 'schema',
  needs: TOO_MANY_QUERIES_NEEDS,
  severity: 'high',
  message: META.message,
  docs: META.docs,
  thresholds: META.thresholds,
  samples: META.samples,
  analyze(ctx): Finding[] {
    return detectTooManyQueries(ctx.facts['query-sites'], ctx.thresholds);
  },
};

/** The one query-site-servable schema rule this slice migrates. */
export const querySiteRules: readonly RuleDefinition<TooManyQueriesNeeds>[] = [tooManyQueries];
