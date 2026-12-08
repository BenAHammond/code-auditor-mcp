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

import type { RuleDefinition, Finding, Entity } from '../types.js';
import type { Severity } from '../../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import {
  DependencyGraphBuilder,
  isMemberReference,
  namespaceBindings,
  referencedName,
  type DependencyIssue,
  type DependencySuggestion,
} from '../../analyzers/cross-language/DependencyGraphBuilder.js';
import type { CrossLanguageEntity, CrossReference } from '../../types/crossLanguage.js';
import { resolveLuaModuleEdges } from '../../languages/lua/luaModules.js';
import path from 'node:path';

/** The shared declaration for the six dependency-graph rules. */
type DependencyGraphNeeds = {
  readonly formats: readonly ['typescript', 'tsx', 'javascript', 'go'];
  readonly facts: readonly ['cross-language-entities'];
};

/**
 * The cycle rules also read Lua: the `lua` producer emits one `module` entity per
 * file, and {@link buildReferences} resolves its namespace and `require` links file
 * → file. The coupling rules do not declare `lua`. They cluster nodes by language,
 * so every Lua file falls in one cluster and no pair of Lua files can be reported.
 * The orphan rules do not declare it either: a Lua module entity is exported, and
 * whether a Lua file is referenced is unreferenced-module's reading.
 */
type CycleNeeds = {
  readonly formats: readonly ['typescript', 'tsx', 'javascript', 'go', 'lua'];
  readonly facts: readonly ['cross-language-entities'];
};

/** A Lua file's module entity (see `luaModuleEntities.ts`). */
function isLuaModule(e: Entity): boolean {
  return e.language === 'lua' && e.metadata?.luaModule !== undefined;
}

/**
 * The file → file references between Lua module entities: their addon-namespace
 * and `require` links, resolved by `resolveLuaModuleEdges`.
 */
function luaModuleReferences(entities: Entity[], projectRoot: string): CrossReference[] {
  const byFile = new Map<string, Entity>();
  const modules = [];
  for (const e of entities) {
    if (!isLuaModule(e)) continue;
    byFile.set(e.file, e);
    const links = e.metadata!.luaModule!;
    modules.push({ file: e.file, publishes: links.publishes, uses: links.uses, requires: links.requires });
  }
  return resolveLuaModuleEdges(modules, projectRoot).map(({ from, to }) => ({
    sourceId: byFile.get(from)!.id,
    targetId: byFile.get(to)!.id,
    type: 'imports' as const,
    sourceLanguage: 'lua',
    targetLanguage: 'lua',
    confidence: 0.7,
  }));
}

/** Name a Lua module node by its path under the project root, so a cycle reads `Logic/Method.lua`. */
function withLuaModuleNames(entities: Entity[], projectRoot: string): Entity[] {
  if (!projectRoot) return entities;
  return entities.map((e) => (isLuaModule(e) ? { ...e, name: path.relative(projectRoot, e.file).split(path.sep).join('/') } : e));
}

const META = RULE_REGISTRY;

/** The suggestion severity map, verbatim from the reducer's HEALTH_SEVERITY. */
const SUGGESTION_SEVERITY: Record<DependencySuggestion['type'], Severity> = {
  'break-cycles': 'severe',
  'reduce-coupling': 'high',
  'review-orphans': 'severe',
};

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
function buildReferences(entities: Entity[], projectRoot = ''): CrossReference[] {
  const byName = new Map<string, Entity[]>();
  for (const e of entities) {
    if (isLuaModule(e)) continue;
    const key = e.name.toLowerCase();
    const list = byName.get(key) ?? [];
    list.push(e);
    byName.set(key, list);
  }

  const refs: CrossReference[] = luaModuleReferences(entities, projectRoot);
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
async function computeGraph(rawEntities: Entity[], projectRoot = ''): Promise<GraphResult> {
  const entities = withLuaModuleNames(rawEntities, projectRoot);
  const builder = new DependencyGraphBuilder();
  const references = buildReferences(entities, projectRoot);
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
): Promise<Finding[]> {
  const { issues, idToEntity } = await computeGraph(entities, projectRoot);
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
      // §7 — anchor the cycle/tight-coupling finding to the resolvable node that
      // located it, so two issues in one file do not collapse to one fingerprint.
      symbol: a?.name,
    });
  }
  return out;
}

/** Read one suggestion type and emit its finding. */
async function suggestionToFindings(
  entities: Entity[],
  type: DependencySuggestion['type'],
  id: string,
  projectRoot = '',
): Promise<Finding[]> {
  const { suggestions } = await computeGraph(entities, projectRoot);
  const out: Finding[] = [];
  for (const s of suggestions) {
    if (s.type !== type) continue;
    out.push({
      ruleId: id,
      severity: SUGGESTION_SEVERITY[type],
      message: s.description,
      file: '(multiple)',
      line: 0,
    });
  }
  return out;
}

// ── circular-dependency ──────────────────────────────────────────────────────

const circularDependency: RuleDefinition<CycleNeeds> = {
  id: 'circular-dependency',
  analyzer: 'dependency-graph',
  needs: { formats: ['typescript', 'tsx', 'javascript', 'go', 'lua'], facts: ['cross-language-entities'] },
  severity: 'severe',
  message: META['circular-dependency'].message,
  docs: META['circular-dependency'].docs,
  thresholds: META['circular-dependency'].thresholds,
  samples: META['circular-dependency'].samples,
  async analyze(ctx): Promise<Finding[]> {
    return issueToFindings(ctx.facts['cross-language-entities'], 'circular-dependency', 'circular-dependency', ctx.projectRoot ?? '');
  },
};

// ── tight-coupling ───────────────────────────────────────────────────────────

const tightCoupling: RuleDefinition<DependencyGraphNeeds> = {
  id: 'tight-coupling',
  analyzer: 'dependency-graph',
  needs: { formats: ['typescript', 'tsx', 'javascript', 'go'], facts: ['cross-language-entities'] },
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

const orphanedNodes: RuleDefinition<DependencyGraphNeeds> = {
  id: 'orphaned-nodes',
  analyzer: 'dependency-graph',
  needs: { formats: ['typescript', 'tsx', 'javascript', 'go'], facts: ['cross-language-entities'] },
  severity: 'severe',
  message: META['orphaned-nodes'].message,
  docs: META['orphaned-nodes'].docs,
  thresholds: META['orphaned-nodes'].thresholds,
  samples: META['orphaned-nodes'].samples,
  async analyze(ctx): Promise<Finding[]> {
    const { issues, idToEntity } = await computeGraph(ctx.facts['cross-language-entities']);
    const out: Finding[] = [];
    for (const issue of issues) {
      if (issue.type !== 'orphaned-nodes') continue;
      for (const id of issue.affectedNodes) {
        const orphan = idToEntity.get(id);
        if (!orphan) continue;
        out.push({
          ruleId: 'orphaned-nodes',
          severity: issue.severity,
          message: `Orphaned node "${orphan.name}": nothing calls or references it.`,
          file: orphan.file,
          line: orphan.startLine,
          symbol: orphan.name,
        });
      }
    }
    return out;
  },
};

// ── break-cycles ─────────────────────────────────────────────────────────────

const breakCycles: RuleDefinition<CycleNeeds> = {
  id: 'break-cycles',
  analyzer: 'dependency-graph',
  needs: { formats: ['typescript', 'tsx', 'javascript', 'go', 'lua'], facts: ['cross-language-entities'] },
  severity: 'severe',
  message: META['break-cycles'].message,
  docs: META['break-cycles'].docs,
  thresholds: META['break-cycles'].thresholds,
  samples: META['break-cycles'].samples,
  async analyze(ctx): Promise<Finding[]> {
    return suggestionToFindings(ctx.facts['cross-language-entities'], 'break-cycles', 'break-cycles', ctx.projectRoot ?? '');
  },
};

// ── reduce-coupling ──────────────────────────────────────────────────────────

const reduceCoupling: RuleDefinition<DependencyGraphNeeds> = {
  id: 'reduce-coupling',
  analyzer: 'dependency-graph',
  needs: { formats: ['typescript', 'tsx', 'javascript', 'go'], facts: ['cross-language-entities'] },
  severity: 'high',
  message: META['reduce-coupling'].message,
  docs: META['reduce-coupling'].docs,
  thresholds: META['reduce-coupling'].thresholds,
  samples: META['reduce-coupling'].samples,
  async analyze(ctx): Promise<Finding[]> {
    return suggestionToFindings(ctx.facts['cross-language-entities'], 'reduce-coupling', 'reduce-coupling');
  },
};

// ── review-orphans ───────────────────────────────────────────────────────────

const reviewOrphans: RuleDefinition<DependencyGraphNeeds> = {
  id: 'review-orphans',
  analyzer: 'dependency-graph',
  needs: { formats: ['typescript', 'tsx', 'javascript', 'go'], facts: ['cross-language-entities'] },
  severity: 'severe',
  message: META['review-orphans'].message,
  docs: META['review-orphans'].docs,
  thresholds: META['review-orphans'].thresholds,
  samples: META['review-orphans'].samples,
  async analyze(ctx): Promise<Finding[]> {
    return suggestionToFindings(ctx.facts['cross-language-entities'], 'review-orphans', 'review-orphans');
  },
};

/** The six dependency-graph rules this slice migrates, in registry order. */
export const dependencyGraphRules: readonly (RuleDefinition<DependencyGraphNeeds> | RuleDefinition<CycleNeeds>)[] = [
  circularDependency,
  breakCycles,
  tightCoupling,
  reduceCoupling,
  orphanedNodes,
  reviewOrphans,
];
