/**
 * Spec 68 §3.2 — the per-file `react-component` producer.
 *
 * Projects a parsed file's React components onto the serializable
 * `ReactComponentScan` fact by running `scanParsedFile` — the scan half of
 * `componentScanner.scanFile` — over the already-parsed `ReaderFile`. The legacy
 * react visitor called `scanFile` (which read the file off disk and re-parsed);
 * the phase model already holds the parsed tree, so the producer runs the scan
 * body directly over `file.ast` + `file.source` and lets the tree die with the
 * file.
 *
 * The producer never decides "is this a finding" — it projects the component
 * universe (metadata, imports, JSX elements, hooks, props, complexity). The
 * rules own the classification: they re-cast the fact back to
 * `ComponentScanResult` (structurally identical) and run the existing
 * `analyzeComponent` / `checkCircularDependencies` / `checkErrorBoundaryUsage` /
 * `checkRawElements` detectors, so the classification half is bit-identical to
 * the legacy path.
 *
 * `extractHooks` is always true here: the legacy visitor tied it to
 * `checkHooksRules`, but `hooks-naming` gates on that flag itself, so the
 * extraction choice has no effect on findings — and a fact should carry the
 * full projection regardless of which rules happen to be enabled.
 */

import type { ReaderFile } from '../readerFile.js';
import type { ReactComponentScan } from '../../facts/react.js';
import { scanParsedFile } from './reactComponentScan.js';
import { relativeImportCandidates } from './importClassification.js';

/** The options the legacy react visitor used, with `extractHooks` pinned true. */
const SCAN_OPTIONS = {
  includeTests: false,
  includeStories: false,
  extractProps: true,
  extractHooks: true,
  extractImports: true,
  detectComplexity: true,
};

/**
 * One file's scanned components as a single `ReactComponentScan` fragment.
 *
 * @param file - The parsed file whose components are scanned.
 * @returns The file's component universe (metadata, imports, JSX, hooks, props).
 */
export function extractReactComponents(file: ReaderFile): ReactComponentScan {
  const scanned = scanParsedFile(file.ast, file.source, file.file, SCAN_OPTIONS);
  // A relative import carries the files it could name, resolved the way the
  // module system resolves it (`./Row.js` reaches `Row.tsx`).
  const imports = scanned.imports.map((imp) => {
    const candidates = relativeImportCandidates(imp.path, file.file);
    return candidates.length > 0 ? { ...imp, candidates } : { ...imp };
  });
  return { ...scanned, imports };
}
