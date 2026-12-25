/**
 * Spec 68 §3.2 — the dependency-graph rules, migrated to `analyze(ctx)`.
 *
 * The six rules here read the `cross-language-entities` fact (a flat array of
 * `Entity`) and reduce it through `DependencyGraphBuilder` — the same pure class
 * the legacy Stage-4 reducer ran. The reducer (`createDependencyGraphReducer`
 * in pipelineAdapters.ts) already took `entities` + built references + called
 * `buildGraph` + `analyzeDependencyHealth` and then mapped `DependencyIssue` /
 * `DependencySuggestion` records to findings; that mapping is re-homed verbatim
 * here, one rule per issue/suggestion type:
 *
 *   issue type        → rule                suggestion type     → rule
 *   circular-dependency → circular-dependency  break-cycles        → break-cycles
 *   tight-coupling    → tight-coupling        reduce-coupling     → reduce-coupling
 *   orphaned-nodes    → orphaned-nodes        review-orphans      → review-orphans
 *
 * Each rule re-derives the graph from the fact (the phase model hands every
 * rule the full corpus-wide `Entity[]`), so the graph build is recomputed once
 * per rule in the in-process runner; §6's corpus processors move it to a single
 * shared computation. Recomputing per rule is correct and deterministic — the
 * graph algorithms iterate in entity order, and the fact array order is fixed.
 *
 * `buildReferences` is re-homed (not imported) from `clBuildReferences` in
 * pipelineAdapters.ts, because that private helper is deleted with the reducer
 * in §15. `DependencyGraphBuilder` itself survives §15 — it imports no analyzer
 * class and no pipeline, so the rules import it directly.
 *
 * The seventh dependency-graph rule, `unreferenced-module`, is not here: it reads
 * the file-level `imports`/`hasExports` half of the cross-language visitor, a
 * `file-imports` fact the current producer does not emit (RENEW — lands with
 * §8's reachability fact). The 3 schema-validator rules (`schema-field-mismatch`,
 * `missing-field`, `extra-field`) read a `Entity` shape the schema-validator
 * reducer enriches at reduce time (ENRICH), so they land with §8 too.
 */

import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, ReachabilityFact, TestFunctionsFact } from '../types.js';
import type { FunctionIndexFact } from '../../facts/functionIndex.js';
import { buildRunCallGraph } from '../runCallGraph.js';
import type { Entity } from '../../facts/entities.js';
import type { ModuleLinkFact } from '../../facts/graph.js';
import type { Resolution } from '../../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import {
  DependencyGraphBuilder,
  isMemberReference,
  namespaceBindings,
  referencedName,
  type DependencyIssue,
  type DependencySuggestion,
} from '../../core/dependencyGraphBuilder.js';
import type { CrossLanguageEntity, CrossReference } from '../../facts/crossLanguage.js';
import path from 'node:path';

/** `orphaned-nodes` also reads the run's functions and the test functions the
 *  run left out, to say which tests (if any) are an orphan's only callers. */
const ORPHAN_NEEDS = declareNeeds({
  typescript: { reads: ['cross-language-entities', 'function-index', 'test-functions'] },
  go: { reads: ['cross-language-entities', 'function-index', 'test-functions'] },
  lua: { unsupported: true },
});
type OrphanNeeds = typeof ORPHAN_NEEDS;

/** `tight-coupling` is two clusters that call each other both ways. A Go
 *  cluster is its package, and two packages that depend on each other are an
 *  import cycle, which the Go compiler rejects. */
const TIGHT_COUPLING_NEEDS = declareNeeds({
  typescript: { reads: ['cross-language-entities'] },
  go: { inapplicable: 'compiler-rejects' },
  lua: { unsupported: true },
});
type TightCouplingNeeds = typeof TIGHT_COUPLING_NEEDS;

/**
 * The cycle rules also read Lua: the `lua` producer emits one `module` entity per
 * file, and the `module-links` fact carries its resolved namespace and `require`
 * links file → file. The coupling rules do not declare `lua`. They cluster nodes by language,
 * so every Lua file falls in one cluster and no pair of Lua files can be reported.
 * The orphan rules do not declare it either: a Lua module entity is exported, and
 * whether a Lua file is referenced is unreferenced-module's reading.
 */
const CYCLE_NEEDS = declareNeeds({
  typescript: { reads: ['cross-language-entities', 'reachability'] },
  go: { reads: ['cross-language-entities'] },
  lua: { reads: ['cross-language-entities', 'module-links'] },
});
type CycleNeeds = typeof CYCLE_NEEDS;

/** A whole-file module node (see `module-links`). */
function isModule(e: Entity): boolean {
  return e.metadata?.isModule === true;
}

/** The file → file references between module nodes, from the resolved links. */
function moduleReferences(entities: Entity[], links: readonly ModuleLinkFact[]): CrossReference[] {
  const byFile = new Map<string, Entity>();
  for (const e of entities) if (isModule(e)) byFile.set(e.file, e);
  const refs: CrossReference[] = [];
  for (const { from, to } of links) {
    const source = byFile.get(from);
    const target = byFile.get(to);
    if (!source || !target) continue;
    refs.push({ sourceId: source.id, targetId: target.id, type: 'imports', sourceLanguage: source.language, targetLanguage: target.language, confidence: 0.7 });
  }
  return refs;
}

/** Name a module node by its path under the project root, so a cycle reads `Logic/Method.lua`. */
function withModuleNames(entities: Entity[], projectRoot: string): Entity[] {
  if (!projectRoot) return entities;
  return entities.map((e) => (isModule(e) ? { ...e, name: path.relative(projectRoot, e.file).split(path.sep).join('/') } : e));
}

const META = RULE_REGISTRY;

/** The suggestion severity map, verbatim from the reducer's HEALTH_SEVERITY. */
/**
 * The remedy each graph issue carries as its finding's `resolution`. These were
 * once three separate "suggestion" rules (break-cycles, reduce-coupling,
 * review-orphans) anchored at no file or line, so the hook-contract guard
 * dropped every one of them; the advice belongs on the finding it advises on.
 */
const ISSUE_REMEDY: Record<DependencyIssue['type'], Resolution> = {
  'circular-dependency': {
    action: 'break-cycle',
    summary: 'Break the cycle: move the shared piece both sides need into its own module, or invert one edge behind an interface the other side owns. ' +
      'If the cycle is only through type imports that the compiler erases, keep it and dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).',
  },
  'tight-coupling': {
    action: 'reduce-coupling',
    summary: 'Reduce the coupling between these modules: extract the interface one side calls through, and depend on that instead of the other module directly. ' +
      'If the two are one unit split across files on purpose, keep it and dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).',
  },
  'orphaned-nodes': {
    action: 'remove-or-wire',
    summary: 'If nothing uses it, delete it; if production code should use it, call it from there. ' +
      'If something the audit cannot see calls it (a framework hook, a CLI command, a call by name, a file in excludePaths), ' +
      'dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).',
  },
};

/** The remedy for an orphan whose only callers are tests. */
const TEST_ONLY_REMEDY: Resolution = {
  action: 'remove-or-wire',
  summary: 'Only tests call it. If it is dead, delete it together with the tests that call it. ' +
    'If it exists only so those tests can check it (a mirror of a script or a contract), move it into a test file ' +
    '(Go: a `_test.go` file of the same package) so production code does not carry it. ' +
    'If production code should use it, call it from there.',
};

/**
 * The test files whose functions call each run function, keyed `file\0name`.
 * One call graph over the run's functions and the test functions the run left
 * out, resolved the way `cross-domain/uncovered-risk` resolves reach from tests.
 *
 * @param functions - The run's `function-index` fact.
 * @param tests - The `test-functions` fact.
 * @returns For each run function a test calls, the calling test files, sorted.
 */
function testCallers(functions: readonly FunctionIndexFact[], tests: TestFunctionsFact): Map<string, string[]> {
  const testFiles = new Set(tests.files);
  const graph = buildRunCallGraph([...functions, ...tests.functions]);
  const byId = new Map(graph.functions.map((f) => [f.id, f]));
  const callers = new Map<string, Set<string>>();
  for (const { fromId, toId } of graph.callEdges) {
    const from = byId.get(fromId);
    const to = byId.get(toId);
    if (!from || !to || !testFiles.has(from.filePath) || testFiles.has(to.filePath)) continue;
    const key = `${to.filePath}\0${to.name}`;
    const set = callers.get(key) ?? new Set<string>();
    set.add(from.filePath);
    callers.set(key, set);
  }
  return new Map([...callers].map(([k, v]) => [k, [...v].sort()]));
}

/**
 * A module-level (non-method) function: reachable from another file only by name.
 *
 * @param e - A graph entity.
 * @returns True for a non-method, non-class-qualified function entity.
 */
function isFreeFunction(e: Entity): boolean {
  return e.type === 'function' && e.metadata?.isMethod !== true && !e.name.includes('.');
}

/**
 * Build the call cross-references by resolving each entity's extracted callee
 * names against the corpus entity-name index (re-homed from `clBuildReferences`).
 */
function buildReferences(entities: Entity[], links: readonly ModuleLinkFact[] = []): CrossReference[] {
  const byName = new Map<string, Entity[]>();
  for (const e of entities) {
    if (isModule(e)) continue;
    const key = e.name.toLowerCase();
    const list = byName.get(key) ?? [];
    list.push(e);
    byName.set(key, list);
  }

  const refs: CrossReference[] = moduleReferences(entities, links);
  for (const e of entities) {
    const callees = (e.metadata?.callees as string[] | undefined) ?? [];
    const eDir = e.file.split('/').slice(0, -1).join('/');
    const namespaces = namespaceBindings(e);
    for (const callee of callees) {
      const name = referencedName(callee);
      // `client.conversations.history()` calls a member of `client`, never a free
      // function `history` declared in another file — only a bare call, or one
      // through a namespace import of the module (`ns.history()`), reaches one.
      const member = isMemberReference(callee, namespaces);
      // A free function calling itself by bare name is recursing, not a cycle.
      if (name === e.name.toLowerCase()) continue;
      // A nested function (a closure) is lexically reachable only inside its
      // enclosing scope, so a caller in another file can never be calling it —
      // `handle.run(…)` in pipeline.ts is not auditRunner's inner `run`. Without
      // this, the closure becomes the "unique global" for a common name as soon
      // as the other same-named functions are out of the graph (e.g. test
      // files excluded by config) and the graph fabricates a cycle through it.
      const others = (byName.get(name) ?? []).filter(
        (t) =>
          t.id !== e.id &&
          !(t.metadata?.isNested === true && t.file !== e.file) &&
          !(member && t.file !== e.file && isFreeFunction(t)),
      );
      if (others.length === 0) continue;

      // Narrow ambiguous bare-name resolution: same file → same directory →
      // unique global. A missing edge is safer than a fabricated one.
      const sameFile = others.filter((t) => t.file === e.file);
      const sameDir = sameFile.length === 0
        ? others.filter((t) => t.file.split('/').slice(0, -1).join('/') === eDir)
        : [];
      const uniqueGlobal = others.length === 1 ? others : [];
      const chosen = sameFile.length === 1
        ? sameFile
        : sameDir.length === 1
          ? sameDir
          : uniqueGlobal;

      for (const t of chosen) {
        refs.push({
          sourceId: e.id,
          targetId: t.id,
          type: 'calls',
          sourceLanguage: e.language,
          targetLanguage: t.language,
          confidence: 0.7,
        });
      }
    }
  }
  return refs;
}

/** The graph+health result every rule reduces over, plus the id→entity lookup. */
interface GraphResult {
  issues: DependencyIssue[];
  suggestions: DependencySuggestion[];
  idToEntity: Map<string, Entity>;
}

/** Build the dependency graph and its health analysis over the entity fact. */
async function computeGraph(rawEntities: Entity[], projectRoot = '', links: readonly ModuleLinkFact[] = []): Promise<GraphResult> {
  const entities = withModuleNames(rawEntities, projectRoot);
  const builder = new DependencyGraphBuilder();
  const references = buildReferences(entities, links);
  const graph = await builder.buildGraph(entities as unknown as CrossLanguageEntity[], references);
  const health = await builder.analyzeDependencyHealth(graph);
  const idToEntity = new Map(entities.map((e) => [e.id, e] as const));
  return { issues: health.issues, suggestions: health.suggestions, idToEntity };
}

/** The first affected node that resolves to a real entity — the finding anchor. */
function anchor(issue: DependencyIssue, idToEntity: Map<string, Entity>): Entity | undefined {
  return issue.affectedNodes.map((id) => idToEntity.get(id)).find(Boolean);
}

/** Read one issue type and emit its single finding (cycles/tight-coupling).
 *  The reducer anchors these to the first resolvable affected node and carries
 *  the health analysis' own severity (`issue.severity`), not a rule-level one. */
async function issueToFindings(
  entities: Entity[],
  type: DependencyIssue['type'],
  id: string,
  projectRoot = '',
  built?: GraphResult,
): Promise<Finding[]> {
  const { issues, idToEntity } = built ?? await computeGraph(entities, projectRoot);
  const out: Finding[] = [];
  for (const issue of issues) {
    if (issue.type !== type) continue;
    const a = anchor(issue, idToEntity);
    out.push({
      ruleId: id,
      severity: issue.severity,
      message: issue.description,
      file: a?.file ?? '(unknown)',
      line: a?.startLine ?? 0,
      resolution: { ...ISSUE_REMEDY[type], ...(a?.name ? { symbols: [a.name] } : {}) },
      // §7 — anchor the cycle/tight-coupling finding to the resolvable node that
      // located it, so two issues in one file do not collapse to one fingerprint.
      symbol: a?.name,
    });
  }
  return out;
}

// ── circular-dependency ──────────────────────────────────────────────────────

type ValueImportGraph = NonNullable<ReachabilityFact['valueImportsOf']>;

/**
 * The strongly connected groups of two or more files in the value-import graph
 * (Tarjan, iterative so a deep import chain cannot overflow the stack).
 *
 * @param graph - Source file → value-import targets.
 * @returns Each cycle group's files, sorted, groups in order of their first file.
 */
export function importCycleGroups(graph: ValueImportGraph): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const groups: string[][] = [];
  const lowOf = (n: string): number => low.get(n) ?? Number.MAX_SAFE_INTEGER;
  const indexOf = (n: string): number => index.get(n) ?? Number.MAX_SAFE_INTEGER;
  let next = 0;
  for (const start of Object.keys(graph).sort()) {
    if (index.has(start)) continue;
    const work: Array<{ node: string; edge: number }> = [{ node: start, edge: 0 }];
    index.set(start, next); low.set(start, next); next++;
    stack.push(start); onStack.add(start);
    while (work.length > 0) {
      const frame = work[work.length - 1];
      const edges = graph[frame.node] ?? [];
      if (frame.edge < edges.length) {
        const target = edges[frame.edge++].target;
        if (!index.has(target)) {
          index.set(target, next); low.set(target, next); next++;
          stack.push(target); onStack.add(target);
          work.push({ node: target, edge: 0 });
        } else if (onStack.has(target)) {
          low.set(frame.node, Math.min(lowOf(frame.node), indexOf(target)));
        }
        continue;
      }
      work.pop();
      if (work.length > 0) {
        const parent = work[work.length - 1].node;
        low.set(parent, Math.min(lowOf(parent), lowOf(frame.node)));
      }
      if (low.get(frame.node) === index.get(frame.node)) {
        const group: string[] = [];
        for (let member = stack.pop(); member !== undefined; member = stack.pop()) {
          onStack.delete(member);
          group.push(member);
          if (member === frame.node) break;
        }
        if (group.length > 1) groups.push(group.sort());
      }
    }
  }
  return groups.sort((a, b) => a[0].localeCompare(b[0]));
}

/**
 * One concrete cycle through a group's first file: the shortest import path
 * from it back to itself, staying inside the group.
 */
function cycleThrough(group: string[], graph: ValueImportGraph): Array<{ file: string; line: number }> {
  const members = new Set(group);
  const start = group[0];
  const via = new Map<string, { from: string; line: number }>();
  const queue = [start];
  for (let head = 0; head < queue.length; head++) {
    const file = queue[head];
    for (const { target, line } of graph[file] ?? []) {
      if (!members.has(target)) continue;
      if (target === start) {
        const path: Array<{ file: string; line: number }> = [{ file, line }];
        for (let step = via.get(file); step; step = via.get(step.from)) path.unshift({ file: step.from, line: step.line });
        return path;
      }
      if (via.has(target)) continue;
      via.set(target, { from: file, line });
      queue.push(target);
    }
  }
  return [];
}

/**
 * circular-dependency over module imports: one finding per group of TS/JS files
 * that import values from each other in a cycle, anchored at the group's first
 * file on the import that starts the cycle.
 *
 * @param reachability - The run's reachability fact (its value-import graph).
 * @param projectRoot - Project root, for the files named in the message.
 * @param callCycleFiles - Files holding a function in a reported call cycle.
 * @returns The import-cycle findings.
 */
function importCycleFindings(reachability: ReachabilityFact | undefined, projectRoot: string, callCycleFiles: ReadonlySet<string>): Finding[] {
  const graph = reachability?.valueImportsOf;
  if (!graph) return [];
  const rel = (f: string): string => (projectRoot ? path.relative(projectRoot, f).split(path.sep).join('/') : f);
  const out: Finding[] = [];
  for (const group of importCycleGroups(graph)) {
    // Functions in every one of these files already call round in a cycle, and
    // that finding names them: the import cycle under it adds nothing.
    if (group.every((f) => callCycleFiles.has(f))) continue;
    const cycle = cycleThrough(group, graph);
    if (cycle.length === 0) continue;
    const chain = [...cycle.map((s) => rel(s.file)), rel(cycle[0].file)].join(' → ');
    const extra = group.length > cycle.length ? ` (${group.length} files import each other in this group)` : '';
    out.push({
      ruleId: 'circular-dependency',
      severity: 'severe',
      message: `Circular import: ${chain}${extra}.`,
      file: cycle[0].file,
      line: cycle[0].line,
      resolution: { ...ISSUE_REMEDY['circular-dependency'], symbols: group.map(rel) },
      symbol: chain,
    });
  }
  return out;
}

const circularDependency: RuleDefinition<CycleNeeds> = {
  id: 'circular-dependency',
  analyzer: 'dependency-graph',
  needs: CYCLE_NEEDS,
  severity: 'severe',
  message: META['circular-dependency'].message,
  docs: META['circular-dependency'].docs,
  thresholds: META['circular-dependency'].thresholds,
  samples: META['circular-dependency'].samples,
  async analyze(ctx): Promise<Finding[]> {
    const entities = ctx.facts['cross-language-entities'];
    const root = ctx.projectRoot ?? '';
    const built = await computeGraph(entities, root, ctx.facts['module-links'] ?? []);
    const calls = await issueToFindings(entities, 'circular-dependency', 'circular-dependency', root, built);
    const callCycleFiles = new Set(
      built.issues.filter((i) => i.type === 'circular-dependency')
        .flatMap((i) => i.affectedNodes.map((id) => built.idToEntity.get(id)?.file))
        .filter((f): f is string => Boolean(f)),
    );
    return [...calls, ...importCycleFindings(ctx.facts['reachability'], root, callCycleFiles)];
  },
};

// ── tight-coupling ───────────────────────────────────────────────────────────

const tightCoupling: RuleDefinition<TightCouplingNeeds> = {
  id: 'tight-coupling',
  analyzer: 'dependency-graph',
  needs: TIGHT_COUPLING_NEEDS,
  severity: 'high',
  message: META['tight-coupling'].message,
  docs: META['tight-coupling'].docs,
  thresholds: META['tight-coupling'].thresholds,
  thresholdRationale: META['tight-coupling'].thresholdRationale,
  samples: META['tight-coupling'].samples,
  async analyze(ctx): Promise<Finding[]> {
    return issueToFindings(ctx.facts['cross-language-entities'], 'tight-coupling', 'tight-coupling');
  },
};

// ── orphaned-nodes ───────────────────────────────────────────────────────────

const orphanedNodes: RuleDefinition<OrphanNeeds> = {
  id: 'orphaned-nodes',
  analyzer: 'dependency-graph',
  needs: ORPHAN_NEEDS,
  severity: 'severe',
  message: META['orphaned-nodes'].message,
  docs: META['orphaned-nodes'].docs,
  thresholds: META['orphaned-nodes'].thresholds,
  samples: META['orphaned-nodes'].samples,
  async analyze(ctx): Promise<Finding[]> {
    const { issues, idToEntity } = await computeGraph(ctx.facts['cross-language-entities']);
    const tests = ctx.facts['test-functions'];
    const fromTests = testCallers(ctx.facts['function-index'], tests);
    const root = ctx.projectRoot ?? '';
    const shown = (f: string): string => (root ? path.relative(root, f) : f);
    const out: Finding[] = [];
    for (const issue of issues) {
      if (issue.type !== 'orphaned-nodes') continue;
      for (const id of issue.affectedNodes) {
        const orphan = idToEntity.get(id);
        if (!orphan) continue;
        const callers = fromTests.get(`${orphan.file}\0${orphan.name}`) ?? [];
        const testOnly = callers.length > 0;
        const named = callers.slice(0, 3).map(shown).join(', ') + (callers.length > 3 ? ` and ${callers.length - 3} more` : '');
        out.push({
          ruleId: 'orphaned-nodes',
          severity: issue.severity,
          message: testOnly
            ? `Orphaned node "${orphan.name}": only tests call it (${named}); no production code calls or references it.`
            : `Orphaned node "${orphan.name}": nothing in the analyzed code calls or references it` +
              (tests.files.length > 0 ? `, and none of the ${tests.files.length} test files read for this run calls it.` : '.'),
          file: orphan.file,
          line: orphan.startLine,
          symbol: orphan.name,
          resolution: { ...(testOnly ? TEST_ONLY_REMEDY : ISSUE_REMEDY['orphaned-nodes']), symbols: [orphan.name] },
        });
      }
    }
    return out;
  },
};

/** The six dependency-graph rules this slice migrates, in registry order. */
export const dependencyGraphRules: readonly (
  RuleDefinition<CycleNeeds> | RuleDefinition<TightCouplingNeeds> | RuleDefinition<OrphanNeeds>
)[] = [
  circularDependency,
  tightCoupling,
  orphanedNodes,
];
