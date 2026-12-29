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

/**
 * Each scan with every import resolved to the component it reaches: the file
 * that declares it, and its name there. An alias (`@/components/ui/button`)
 * goes through the language's resolver; a barrel (`export { Button } from
 * './Button'`, `export { Button as Legacy }`, `export { default as Button }`,
 * `export *`) is followed to its source; a default import names the file's
 * default-exported binding. So a render counts toward the component its file
 * actually reaches, whatever the importer calls it. An import nothing resolves
 * is left as it was.
 */
function withResolvedImports(results: ComponentScanResult[], exportSymbols: readonly ExportSymbolFact[], projectRoot: string | undefined): ComponentScanResult[] {
  const files = new Set([...results.map((r) => r.filePath), ...exportSymbols.map((e) => e.file)]);
  const declares = new Map(results.map((r) => [r.filePath, new Set(r.components.filter((c) => c.isExported).map((c) => c.name))]));
  const reexports = new Map<string, ExportSymbolFact[]>();
  // Each file's own default-exported binding (`export default Table`, `export { run as default }`):
  // of a wrapping call's candidates, the first that is a component the file declares (exported or
  // not: `withLoading(LinkButton, Button)` wraps the local LinkButton), else the first.
  const components = new Map(results.map((r) => [r.filePath, new Set(r.components.map((c) => c.name))]));
  const defaults = new Map<string, string>();
  for (const e of exportSymbols) {
    if (e.source === undefined && (e.isDefault || e.exported === 'default')) {
      const candidates = e.wraps ?? [e.name];
      defaults.set(e.file, candidates.find((c) => components.get(e.file)?.has(c)) ?? candidates[0]);
    }
    if (e.source === undefined) continue;
    const list = reexports.get(e.file);
    if (list) list.push(e);
    else reexports.set(e.file, [e]);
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
  // `name` is what the importer asks `file` for; the answer is the component's own name where it is declared.
  const declaring = (file: string, name: string, depth: number): { file: string; name: string } | undefined => {
    const local = name === 'default' ? defaults.get(file) : name;
    if (local !== undefined && declares.get(file)?.has(local)) return { file, name: local };
    if (depth < 4) {
      for (const e of reexports.get(file) ?? []) {
        // `export *` never re-exports a default; a clause matches on the name importers use.
        const star = e.name === '*';
        if (star ? name === 'default' : (e.exported ?? e.name) !== name) continue;
        const target = resolve(e.source as string, file);
        const found = target === undefined ? undefined : declaring(target, star ? name : e.name, depth + 1);
        if (found !== undefined) return found;
      }
    }
    // A default whose binding is no component here (`*default*` for `export default () => …`)
    // is still this file's, under that binding: no other component takes its renders. With no
    // default seen at all it stays `default`, for attribution to read the file's one component.
    return name === 'default' && declares.has(file) ? { file, name: local ?? name } : undefined;
  };
  return results.map((r) => ({
    ...r,
    imports: (r.imports ?? []).map((imp) => {
      const target = imp.candidates?.find((f) => files.has(f)) ?? resolve(imp.path, r.filePath);
      const found = target === undefined ? undefined : declaring(target, imp.imported ?? imp.name, 0);
      return found === undefined ? imp : { ...imp, candidates: [found.file], imported: found.name };
    }),
  }));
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
