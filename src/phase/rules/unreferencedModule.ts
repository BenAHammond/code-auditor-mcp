/**
 * Spec 68 §8 — the `unreferenced-module` rule, migrated to `analyze(ctx)`.
 *
 * The ninth dependency-graph rule, and the first to read the §8 file-level
 * facts. The legacy emission lived inside `createDependencyGraphReducer`'s
 * file-reachability block: a file that exports symbols yet is imported by
 * nothing and is not a framework/package entry point is a dead module. This
 * rule re-homes that exact filter over two facts:
 *
 *   - `file-imports` — the per-file `hasExports` (and its file path, so the
 *     entry-point filename heuristic runs here);
 *   - `reachability` — the reverse import adjacency and the package.json
 *     entry-point set, both reduced by the corpus processor.
 *
 * The filename heuristic (`isEntryPointFile`) is the rule's own re-homed pure
 * function; there is no test-file heuristic (`excludePaths` decides tests); the classification "exported + no importers + not an
 * entry point" is the rule's, matching the legacy filter order exactly.
 */

import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, ReachabilityFact } from '../types.js';
import type { FileImportsFact } from '../../facts/imports.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { isModuleEntryPoint, hasUnresolvedDynamicImports } from '../../core/moduleEntryPoints.js';

const UNREFERENCED_MODULE_NEEDS = declareNeeds({
  typescript: { reads: ['file-imports', 'reachability'] },
  go: { reads: ['file-imports', 'reachability'] },
  lua: { reads: ['file-imports', 'reachability'] },
});
type UnreferencedModuleNeeds = typeof UNREFERENCED_MODULE_NEEDS;

const META = RULE_REGISTRY['unreferenced-module'];

/** The finding's claim is what the analysis proves: no importer was resolved from
 *  this tree. "Dead" would overclaim — a module reachable only via a computed
 *  specifier or an external entry the tree cannot see would be reported dead when
 *  it is merely unresolved. */
const MESSAGE = 'Module is exported but has no importer resolved from this tree and is not a framework entry point — unreferenced within this tree. Files excluded from the audit (excludePaths, such as tests) are not read and may still import it.';

/** What to do about it, by what a search of the excluded files finds: the
 *  rule cannot read them (exclusion is config-only), so the agent decides. */
const REMEDY =
  'Search the excluded files (tests, specs) for imports of it, then: ' +
  'if nothing imports it, delete it; ' +
  'if only its own test imports it, delete it together with that test; ' +
  'if several tests or specs import it, it is test support (a fixture, mock or test helper): keep it, and move it to where those tests live, ' +
  'add its path to excludePaths, or dismiss this finding with that reason. ' +
  'If production code was meant to use it, import it where it belongs. ' +
  'If a tool or script loads it by path, run it from a package.json script (a file a script names is an entry point) ' +
  'or dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).';

/** `unreferenced-module`: a module nothing in the tree imports and no framework loads. */
export const unreferencedModuleRule: RuleDefinition<UnreferencedModuleNeeds> = {
  id: 'unreferenced-module',
  analyzer: 'dependency-graph',
  needs: UNREFERENCED_MODULE_NEEDS,
  severity: 'high',
  message: MESSAGE,
  docs: META.docs,
  thresholds: META.thresholds,
  samples: META.samples,
  dispositions: [
    { key: 'clean', description: 'The module is referenced (or is an entry point), so it is not unreferenced within this tree.' },
    { key: 'unreferenced', description: 'The module is exported but has no importer resolved from this tree and is not a framework entry point.' },
  ],
  analyze(ctx): Finding[] {
    const imports: readonly FileImportsFact[] = ctx.facts['file-imports'];
    const reachability: ReachabilityFact = ctx.facts['reachability'];

    // A computed-specifier dynamic import (`import(someVar)` / `require(filepath)`)
    // cannot be resolved into an edge, so "imported by nothing" is unsound for
    // every module while one exists. The corpus-side `computeUnprovenModules`
    // (reachability.ts) surfaces those modules as `unproven` coverage diagnostics;
    // the rule's half is to withhold the dead-code finding so it is never reported
    // as a definite defect alongside that uncertainty.
    if (hasUnresolvedDynamicImports(imports)) return [];

    // A scoped (changed/files/git) run builds the graph from the scoped subset, so a
    // module whose only importers lie outside the scope has no entry in
    // `importersOf`. "No importer resolved from this tree" would then be a claim the
    // evidence cannot support — the same unsoundness as the dynamic-import case — so
    // the finding is withheld and `computeUnprovenModules` surfaces each such module
    // as a `partial-import-graph` coverage diagnostic instead. A whole-repository
    // run is unaffected and still reports genuinely unreferenced modules.
    if (reachability.scoped) return [];

    const entrySet = new Set(reachability.packageEntryPoints);
    const importersOf = reachability.importersOf;

    const out: Finding[] = [];
    for (const info of imports) {
      if (!info.hasExports) continue;
      const unreferenced =
        !isModuleEntryPoint(info, entrySet) &&
        (importersOf[info.file]?.length ?? 0) === 0;
      // Directive H — emit the candidate with the disposition the classifier
      // assigns, including `clean` for an exported module that is referenced.
      ctx.emitCandidate?.({
        ruleId: 'unreferenced-module',
        file: info.file,
        span: { line: 1 },
        disposition: unreferenced ? 'unreferenced' : 'clean',
      });
      if (!unreferenced) continue;
      out.push({
        ruleId: 'unreferenced-module',
        severity: 'high',
        message: MESSAGE,
        file: info.file,
        line: 1,
        // §7 — file-level finding; the module path is the symbol that located it.
        symbol: info.file,
        resolution: { action: 'remove-or-wire-module', summary: REMEDY, files: [info.file] },
      });
    }
    return out;
  },
};
