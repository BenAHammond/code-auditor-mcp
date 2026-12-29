/**
 * Spec 68 §3.2 — the react slice, migrated to `analyze(ctx)`.
 *
 * Per component, `analyzeComponent`; across components,
 * `checkCircularDependencies` / `checkErrorBoundaryUsage` / `checkRawElements`.
 * Both read the `react-component` fact, whose producer (`scanParsedFile`) did
 * the tree-sitter walk that builds the component universe and lets the tree die
 * with the file.
 *
 * The rules re-cast the fact to `ComponentScanResult` (structurally identical)
 * and run the detectors over it. `extractHooks` is pinned true in the producer;
 * `hooks-naming` gates on `checkHooksRules` itself.
 *
 * `complexity` aggregates both emitters that share the rule ID:
 * the per-component `checkComponentComplexity` (inside `analyzeComponent`) and
 * the cross-component `checkCircularDependencies`. `performance` likewise
 * aggregates every `analyzeComponent` finding whose `rule` is `performance`
 * (memoization, inline-`onClick`, and missing-list-keys all share it).
 *
 * `message` / `docs` / `thresholds` / `samples` are the same text the rule
 * registry carries (ruleRegistry.ts), pulled by reference. `severity` and
 * `analyze` are new here; the registry never carried `severity`.
 */

import { declareNeeds } from '../languageCoverage.js';
import { supportForFile } from '../languageSupport.js';
import * as path from 'node:path';
import type { ExportSymbolFact } from '../../facts/imports.js';
import { ANONYMOUS_DEFAULT } from '../../core/exportNames.js';
import type { RuleDefinition, Finding, ThresholdValues } from '../types.js';
import { remedyOf } from '../types.js';
import type { ReactComponentScan } from '../../facts/react.js';
import type { ReactViolation, ReactAnalyzerConfig, ComponentScanResult } from '../../types.js';
import {
  analyzeComponent,
  checkCircularDependencies,
  checkErrorBoundaryUsage,
  checkRawElements,
  DEFAULT_REACT_CONFIG,
} from '../../analyzers/reactAnalyzer.js';
import { buildComponentTree } from '../../core/componentTree.js';
import { registryFields } from '../../analyzers/ruleRegistry.js';

/** The shared declaration for every react rule in this slice. */
const REACT_NEEDS = declareNeeds({
  typescript: { reads: ['react-component', 'export-symbols'] },
  go: { inapplicable: 'react-jsx' },
  lua: { inapplicable: 'react-jsx' },
});
type ReactNeeds = typeof REACT_NEEDS;

/** Merge the runtime react defaults under the resolved threshold keys, so a
 *  partial config still yields every required field. */
function reactConfig(t: ThresholdValues): ReactAnalyzerConfig {
  return { ...DEFAULT_REACT_CONFIG, ...(t as Partial<ReactAnalyzerConfig>) };
}

/** Re-cast the fact back to the legacy scan-result shape the detectors read. */
function scans(facts: readonly ReactComponentScan[]): ComponentScanResult[] {
  return facts as unknown as ComponentScanResult[];
}

/** One finding, in the unified shape §7 converges on. */
function toFinding(v: ReactViolation): Finding {
  return {
    ruleId: v.rule,
    severity: v.severity,
    message: v.message,
    file: v.file,
    line: v.line,
    column: v.column,
    ...(v.componentName ? { symbol: v.componentName } : {}),
    ...remedyOf(v),
  };
}

/** The per-component half of the legacy visitor: `analyzeComponent` over every
 *  component in every scan. `analyzeComponent` applies the config gates itself
 *  (`checkHooksRules`, `requirePropTypes`, `checkUnnecessaryRerenders`,
 *  `checkAccessibility`, `requireKeyProps`), so a rule that filters this output
 *  to its own `rule` inherits the gate exactly. */
function perComponent(all: ComponentScanResult[], cfg: ReactAnalyzerConfig): ReactViolation[] {
  const memoByFile = new Map(all.map((sr) => [sr.filePath, memoNamesOf(sr)] as const));
  const anywhere = new Set([...memoByFile.values()].flatMap((names) => [...names]));
  const out: ReactViolation[] = [];
  for (const sr of all) {
    const memoComponents = memoVisibleIn(sr, memoByFile, anywhere);
    for (const comp of sr.components ?? []) {
      out.push(...analyzeComponent(comp, cfg, { memoComponents }));
    }
  }
  return out;
}

/** The names one file wraps in or binds to `memo(…)`. */
function memoNamesOf(sr: ComponentScanResult): ReadonlySet<string> {
  return new Set([...(sr.components ?? []).filter((c) => c.componentType === 'memo').map((c) => c.name), ...(sr.memoNames ?? [])]);
}

/**
 * The memo-wrapped component names as one file sees them: its own memo
 * components; a relatively imported name when the file it resolves to wraps
 * that name in memo; and, for a name the file neither declares nor imports
 * relatively (an alias import the scan cannot follow), any memo component of
 * that name in the project.
 */
function memoVisibleIn(sr: ComponentScanResult, memoByFile: ReadonlyMap<string, ReadonlySet<string>>, anywhere: ReadonlySet<string>): ReadonlySet<string> {
  const visible = new Set(memoByFile.get(sr.filePath) ?? []);
  const declared = new Set((sr.components ?? []).map((c) => c.name));
  const imported = new Set<string>();
  for (const imp of sr.imports ?? []) {
    imported.add(imp.name);
    const target = imp.candidates?.find((file) => memoByFile.has(file));
    if (target !== undefined ? memoByFile.get(target)?.has(imp.name) : anywhere.has(imp.name)) visible.add(imp.name);
  }
  for (const name of anywhere) if (!declared.has(name) && !imported.has(name)) visible.add(name);
  return visible;
}

// ── complexity (per-component complexity + cross-component cycles) ───────────

const complexity: RuleDefinition<ReactNeeds> = {
  id: 'complexity',
  analyzer: 'react',
  needs: REACT_NEEDS,
  severity: 'high',
  ...registryFields('complexity'),
  // A component over method-complexity's limit is reported there, once.
  borrowsThresholds: { solid: ['maxMethodComplexity'] },
  analyze(ctx): Finding[] {
    const all = scans(ctx.facts['react-component']);
    const cfg = reactConfig(ctx.thresholds);
    const findings = perComponent(all, cfg)
      .filter((v) => v.rule === 'complexity')
      .map(toFinding);
    // The cross-component arm runs unconditionally in the legacy finalizer.
    findings.push(...checkCircularDependencies(buildComponentTree(all)).map(toFinding));
    return findings;
  },
};

// ── missing-props ────────────────────────────────────────────────────────────

const missingProps: RuleDefinition<ReactNeeds> = {
  id: 'missing-props',
  analyzer: 'react',
  needs: REACT_NEEDS,
  severity: 'high',
  ...registryFields('missing-props'),
  analyze(ctx): Finding[] {
    return perComponent(scans(ctx.facts['react-component']), reactConfig(ctx.thresholds))
      .filter((v) => v.rule === 'missing-props')
      .map(toFinding);
  },
};

// ── hooks-naming ─────────────────────────────────────────────────────────────

const hooksNaming: RuleDefinition<ReactNeeds> = {
  id: 'hooks-naming',
  analyzer: 'react',
  needs: REACT_NEEDS,
  severity: 'high',
  ...registryFields('hooks-naming'),
  analyze(ctx): Finding[] {
    return perComponent(scans(ctx.facts['react-component']), reactConfig(ctx.thresholds))
      .filter((v) => v.rule === 'hooks-naming')
      .map(toFinding);
  },
};

// ── no-error-boundary (app-level, gated by requireErrorBoundaries) ───────────

const noErrorBoundary: RuleDefinition<ReactNeeds> = {
  id: 'no-error-boundary',
  analyzer: 'react',
  needs: REACT_NEEDS,
  severity: 'severe',
  ...registryFields('no-error-boundary'),
  analyze(ctx): Finding[] {
    const cfg = reactConfig(ctx.thresholds);
    // The legacy finalizer gated this on `requireErrorBoundaries !== false`.
    if (cfg.requireErrorBoundaries === false) return [];
    return checkErrorBoundaryUsage(scans(ctx.facts['react-component'])).map(toFinding);
  },
};

// ── performance (memoization + inline handlers + missing keys) ───────────────

const performance: RuleDefinition<ReactNeeds> = {
  id: 'performance',
  analyzer: 'react',
  needs: REACT_NEEDS,
  severity: 'high',
  ...registryFields('performance'),
  analyze(ctx): Finding[] {
    return perComponent(scans(ctx.facts['react-component']), reactConfig(ctx.thresholds))
      .filter((v) => v.rule === 'performance')
      .map(toFinding);
  },
};

// ── accessibility ────────────────────────────────────────────────────────────

const accessibility: RuleDefinition<ReactNeeds> = {
  id: 'accessibility',
  analyzer: 'react',
  needs: REACT_NEEDS,
  severity: 'severe',
  ...registryFields('accessibility'),
  analyze(ctx): Finding[] {
    return perComponent(scans(ctx.facts['react-component']), reactConfig(ctx.thresholds))
      .filter((v) => v.rule === 'accessibility')
      .map(toFinding);
  },
};

// ── raw-element (gated by rawElementCheck) ───────────────────────────────────

/** A component as a module exports it: the file that declares it, and its name there. */
type Declared = { file: string; name: string };

/**
 * Each scan with every import resolved to the component it reaches, and with
 * every component its own module exports counted as exported.
 *
 * Each module's export map (exported name → declaring file and name) is built
 * once: its own exports first, clause renames included (`export { Button as
 * KitButton }`), with a default named by its binding (`export default Table`,
 * a wrapping call's component, `*default*` for one nothing names) and a
 * binding the module imports followed to its module (`import { Button } from
 * './Button'; export { Button }`); then `export { … } from`; then `export *`,
 * which never forwards `default` nor shadows an explicit export. An import
 * resolves through the language's resolver (aliases included) and reads its
 * name off that map, so a render counts toward the component its file
 * actually reaches, whatever the importer calls it. An import nothing resolves
 * is left as it was.
 */
function withResolvedImports(results: ComponentScanResult[], exportSymbols: readonly ExportSymbolFact[], projectRoot: string | undefined): ComponentScanResult[] {
  const files = new Set([...results.map((r) => r.filePath), ...exportSymbols.map((e) => e.file)]);
  const scanOf = new Map(results.map((r) => [r.filePath, r]));
  const componentsOf = new Map(results.map((r) => [r.filePath, new Set(r.components.map((c) => c.name))]));
  const factsOf = new Map<string, ExportSymbolFact[]>();
  for (const e of exportSymbols) {
    const list = factsOf.get(e.file);
    if (list) list.push(e);
    else factsOf.set(e.file, [e]);
  }
  const resolved = new Map<string, string | undefined>();
  const resolve = (specifier: string, from: string): string | undefined => {
    const key = `${path.dirname(from)}\0${specifier}`;
    if (!resolved.has(key)) {
      const r = supportForFile(from).resolveImport?.(specifier, from, files, projectRoot, undefined);
      resolved.set(key, r?.kind === 'in-repo' ? r.path : undefined);
    }
    return resolved.get(key);
  };
  const importTarget = (imp: { path: string; candidates?: string[] }, from: string): string | undefined =>
    imp.candidates?.find((f) => files.has(f)) ?? resolve(imp.path, from);
  const importOf = (file: string, local: string) => scanOf.get(file)?.imports?.find((i) => i.name === local);
  // The binding a local export names: of a wrapping call's candidates, the first that is a
  // component the file declares (exported or not) or imports, or an anonymous one rendering JSX
  // (`*default*`), else the first.
  const bindingOf = (e: ExportSymbolFact): string => {
    const candidates = e.wraps ?? [e.name];
    const isComponent = (c: string) => c === ANONYMOUS_DEFAULT || componentsOf.get(e.file)?.has(c) || (e.wraps !== undefined && importOf(e.file, c) !== undefined);
    return candidates.find(isComponent) ?? candidates[0];
  };
  // What an import binding `local` of `file` reaches, read off its module's export map.
  const importedBinding = (file: string, local: string): Declared | undefined => {
    const imp = importOf(file, local);
    if (imp === undefined) return undefined;
    const target = importTarget(imp, file);
    return target === undefined ? undefined : exportMap(target).get(imp.imported ?? imp.name);
  };
  // Export maps, built depth-first. In a cycle (`export *` both ways) a module still being built
  // reads as empty; a map that read one higher up the stack lacks that module's names, so it is
  // only provisional: reused while that module is built, then dropped once it is final, and
  // rebuilt against it. Final maps never depend on which file an audit reaches first.
  const maps = new Map<string, Map<string, Declared>>();
  const depthOf = new Map<string, number>();
  // A provisional map, with the shallowest unfinished module it read: a reader inherits that.
  const provisional = new Map<string, { map: Map<string, Declared>; reach: number }>();
  const provisionalOrder: string[] = [];
  let reach = Infinity; // the shallowest unfinished module the current build has read
  const exportMap = (file: string): Map<string, Declared> => {
    const final = maps.get(file);
    if (final) return final;
    const pending = provisional.get(file);
    if (pending) {
      reach = Math.min(reach, pending.reach);
      return pending.map;
    }
    const onStack = depthOf.get(file);
    if (onStack !== undefined) {
      reach = Math.min(reach, onStack);
      return new Map();
    }
    const depth = depthOf.size;
    depthOf.set(file, depth);
    const outerReach = reach;
    const provisionalFrom = provisionalOrder.length;
    reach = Infinity;
    const out = new Map<string, Declared>();
    const facts = factsOf.get(file) ?? [];
    for (const e of facts) {
      if (e.source !== undefined || e.name === '*') continue;
      const local = bindingOf(e);
      const key = e.isDefault ? 'default' : (e.exported ?? e.name);
      // A binding the module imports is the component it reaches there; one that is no component
      // here and no import stays this file's: nothing else takes its renders.
      out.set(key, (componentsOf.get(file)?.has(local) ? undefined : importedBinding(file, local)) ?? { file, name: local });
    }
    for (const e of facts) {
      if (e.source === undefined || e.name === '*' || out.has(e.exported ?? e.name)) continue;
      const target = resolve(e.source, file);
      const found = target === undefined ? undefined : exportMap(target).get(e.name);
      if (found) out.set(e.exported ?? e.name, found);
    }
    // Two `export *` providing one name with different sources make it ambiguous: neither is exported.
    const explicit = new Set(out.keys());
    const ambiguous = new Set<string>();
    for (const e of facts) {
      if (e.source === undefined || e.name !== '*') continue;
      const target = resolve(e.source, file);
      for (const [name, found] of target === undefined ? [] : exportMap(target)) {
        if (name === 'default' || explicit.has(name)) continue;
        const seen = out.get(name);
        if (seen === undefined && !ambiguous.has(name)) out.set(name, found);
        else if (seen !== undefined && (seen.file !== found.file || seen.name !== found.name)) {
          out.delete(name);
          ambiguous.add(name);
        }
      }
    }
    // A run that read no export facts for the module: its exported components, as themselves.
    if (!factsOf.has(file)) for (const c of scanOf.get(file)?.components ?? []) if (c.isExported) out.set(c.name, { file, name: c.name });
    depthOf.delete(file);
    if (reach >= depth) {
      // Final: it read nothing unfinished above it. What was provisional on it is rebuilt later.
      maps.set(file, out);
      for (const f of provisionalOrder.splice(provisionalFrom)) provisional.delete(f);
      reach = outerReach;
    } else {
      // What was provisional on this module now depends, through it, on what it read: a depth
      // number freed by this pop must not stand for whichever module takes it next.
      for (const f of provisionalOrder.slice(provisionalFrom)) {
        const p = provisional.get(f);
        if (p && p.reach > reach) p.reach = reach;
      }
      provisional.set(file, { map: out, reach });
      provisionalOrder.push(file);
      reach = Math.min(outerReach, reach);
    }
    return out;
  };
  return results.map((r) => {
    // A component its module exports under any name (`export default memo(Button)`) is exported.
    const exported = new Set([...exportMap(r.filePath).values()].filter((d) => d.file === r.filePath).map((d) => d.name));
    return {
      ...r,
      components: r.components.map((c) => (c.isExported || !exported.has(c.name) ? c : { ...c, isExported: true })),
      imports: (r.imports ?? []).map((imp) => {
        const target = importTarget(imp, r.filePath);
        const asked = imp.imported ?? imp.name;
        // With no default fact at all (none read for that module), attribution reads the file's one component.
        const found = target === undefined ? undefined
          : exportMap(target).get(asked) ?? (asked === 'default' && scanOf.has(target) ? { file: target, name: 'default' } : undefined);
        return found === undefined ? imp : { ...imp, candidates: [found.file], imported: found.name };
      }),
    };
  });
}

const rawElement: RuleDefinition<ReactNeeds> = {
  id: 'raw-element',
  analyzer: 'react',
  needs: REACT_NEEDS,
  severity: 'high',
  ...registryFields('raw-element'),
  analyze(ctx): Finding[] {
    const cfg = reactConfig(ctx.thresholds);
    // The legacy finalizer gated this on `rawElementCheck !== false`.
    if (cfg.rawElementCheck === false) return [];
    return checkRawElements(withResolvedImports(scans(ctx.facts['react-component']), ctx.facts['export-symbols'] ?? [], ctx.projectRoot), cfg, ctx.projectRoot).map(toFinding);
  },
};

/** The seven react rules, in registry order. */
export const reactRules: readonly RuleDefinition<ReactNeeds>[] = [
  hooksNaming,
  complexity,
  missingProps,
  noErrorBoundary,
  performance,
  accessibility,
  rawElement,
];
