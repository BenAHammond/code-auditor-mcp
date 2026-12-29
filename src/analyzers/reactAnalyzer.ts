/**
 * React Component Analyzer
 * Analyzes React components for best practices, performance issues, and common violations
 */

import { ReactViolation, ReactAnalyzerConfig, ComponentMetadata, ComponentScanResult, JsxElementDetail } from '../types.js';
import { withRuleTiming } from './ruleTiming.js';
import { basename, dirname, relative } from 'node:path';
import { DISMISS_WITH_REASON } from '../core/remedies.js';

/**
 * Default configuration for React analyzer
 */
export const DEFAULT_REACT_CONFIG: ReactAnalyzerConfig = {
  // Quality Checks
  requirePropTypes: false, // TypeScript provides type safety
  requireErrorBoundaries: true,
  checkHooksRules: true,
  // Raised 2026-09-12 (size-threshold calibration) — 10 flagged ordinary
  // components with a few conditionals (66 findings on recall-protocol, where
  // every correctness rule is at zero). ESLint's own `complexity` default is 20.
  maxComponentComplexity: 20,
  
  // Performance
  checkUnnecessaryRerenders: true,
  requireMemoization: false, // Only suggest, don't require
  
  // Best Practices
  checkAccessibility: true,
  requireKeyProps: true,

  // Raw Element Detection (Spec 10 R4)
  rawElementCheck: true,
  wrapperMinUsages: 5,
  wrapperMinRenders: 2,
  rawElementWatchList: ['button', 'input', 'select', 'textarea', 'table']
};

/** What the per-component checks can know about the rest of the corpus. */
export interface ReactCorpusContext {
  /** Names of components declared wrapped in `memo` / `React.memo`. */
  readonly memoComponents?: ReadonlySet<string>;
}

/**
 * Analyze a single component for violations.
 *
 * @param component - The component to check.
 * @param config - The React analyzer config (its flags gate each check).
 * @param scanResult - The scan of the component's file.
 * @param corpus - What the checks may know about the other files; the inline
 *   function prop check needs `memoComponents`, and reports nothing without it.
 * @returns The component's violations.
 */
export function analyzeComponent(
  component: ComponentMetadata,
  config: ReactAnalyzerConfig,
  corpus: ReactCorpusContext = {},
): ReactViolation[] {
  const violations: ReactViolation[] = [];
  // A lowercase render helper (`renderCell`) is a function, not a component
  // (react.dev: component names start with a capital letter). Checks that judge
  // the component as a whole (its complexity limit, prop types, memo) do not
  // apply; method-complexity judges it at the function limit. Checks on the
  // elements it returns still do.
  const wholeComponent = !component.renderHelper;

  if (wholeComponent) violations.push(...checkComponentComplexity(component, config));

  // Check hooks rules for functional components
  if (config.checkHooksRules && component.hooks && component.hooks.length > 0) {
    violations.push(...checkHooksRules(component));
  }

  // Check for missing props validation (TypeScript users might skip this)
  if (wholeComponent) violations.push(...checkPropsValidation(component, config));

  // NOTE: per-component `no-error-boundary` is intentionally NOT emitted here.
  // A complex component is only missing an error boundary if NO boundary exists
  // anywhere in the app — which is an app-level fact, not a per-component one.
  // It is checked in `checkErrorBoundaryUsage` (Spec 55 R4).

  // Check for performance issues
  if (config.checkUnnecessaryRerenders) {
    violations.push(...checkPerformanceIssues(component, config, corpus));
  }

  // Check for accessibility issues
  if (config.checkAccessibility && component.jsxElements) {
    violations.push(...checkAccessibility(component));
  }

  // Check for missing keys in lists
  if (config.requireKeyProps && component.jsxElements) {
    violations.push(...checkMissingKeys(component));
  }

  return violations;
}

/** Check component complexity and push a violation when over threshold. */
function checkComponentComplexity(
  component: ComponentMetadata,
  config: ReactAnalyzerConfig
): ReactViolation[] {
  if (!(component.complexity && component.complexity > config.maxComponentComplexity)) {
    return [];
  }
  // Over method-complexity's limit, the function is that rule's finding.
  if (config.maxMethodComplexity !== undefined && component.complexity > config.maxMethodComplexity) {
    return [];
  }
  return [{
    file: component.filePath,
    line: component.lineNumber,
    severity: 'high',
    message: `Component "${component.name}" has cyclomatic complexity ${component.complexity}, exceeding the component maximum of ${config.maxComponentComplexity}.`,
    componentName: component.name,
    rule: 'complexity',
    violationType: 'complexity',
    details: {
      currentComplexity: component.complexity,
      maxComplexity: config.maxComponentComplexity
    },
    suggestion: 'Split the returned JSX into child components, one per section, and move event handlers and derived state into hooks or helpers; each takes its branches with it. ' +
      `If the branches are one flat choice that reads best together (a switch over a status), ${DISMISS_WITH_REASON}`
  }];
}

/** Check for missing props validation and push a violation when absent. */
function checkPropsValidation(
  component: ComponentMetadata,
  config: ReactAnalyzerConfig
): ReactViolation[] {
  if (!config.requirePropTypes || hasPropsValidation(component)) {
    return [];
  }
  return [{
    file: component.filePath,
    line: component.lineNumber,
    severity: 'high',
    message: `Component '${component.name}' is missing prop type definitions`,
    componentName: component.name,
    rule: 'missing-props',
    violationType: 'missing-props',
    suggestion: 'Add TypeScript interface or PropTypes for component props'
  }];
}

/**
 * Check React hooks rules
 */
function checkHooksRules(component: ComponentMetadata): ReactViolation[] {
  const violations: ReactViolation[] = [];
  
  if (!component.hooks) return violations;
  
  // Spec-17 R6: Removed string-context-based "hooks called conditionally" check.
  // The old heuristic (component.context?.includes('if') + hook.name) had a
  // near-100% false-positive rate — any `if` anywhere in the component text
  // triggered a critical violation for every hook. AST-level conditional
  // detection is deferred to Spec 11 (calibration).
  // (old block deleted — see git history)
  
  // Check for custom hooks not starting with 'use'
  const invalidCustomHooks = component.hooks.filter(hook => 
    hook.customHook && !hook.name.startsWith('use')
  );
  
  for (const hook of invalidCustomHooks) {
    violations.push({
      file: component.filePath,
      line: hook.line,
      severity: 'high',
      message: `Custom hook '${hook.name}' should start with 'use'`,
      componentName: component.name,
      rule: 'hooks-naming',
      violationType: 'hooks-naming',
      details: {
        hookName: hook.name
      },
      suggestion: `Rename to 'use${hook.name.charAt(0).toUpperCase()}${hook.name.slice(1)}'`
    });
  }
  
  return violations;
}

/**
 * Check if component has props validation
 */
function hasPropsValidation(component: ComponentMetadata): boolean {
  // The reader's verdict: no props, typed props, or propTypes all count as
  // validated. A component no reader judged is not reported on no evidence.
  return component.propsValidation !== 'unvalidated';
}

/**
 * True when a JSX tag name denotes an intrinsic DOM element rather than a React
 * component. React's JSX transform treats a lowercase identifier (`<button>`,
 * `<div>`, `<img>`) or a hyphenated custom element (`<my-element>`) as a DOM
 * tag, and any uppercase identifier or member expression (`<Button>`,
 * `<Foo.Bar>`) as a component. Intrinsic elements are never memoized, which is
 * the discriminant the inline-function-prop rule depends on. The hyphen arm is
 * required: a custom element is an intrinsic host element just like `<div>`, and
 * the old single-identifier pattern would have misclassified it as a component
 * and flagged an inline handler it can never defeat.
 */
function isIntrinsicElement(tagName: string): boolean {
  return /^[a-z][a-zA-Z0-9]*(-[a-zA-Z0-9]+)*$/.test(tagName);
}

/**
 * Check for performance issues
 */
function checkPerformanceIssues(
  component: ComponentMetadata,
  config: ReactAnalyzerConfig,
  corpus: ReactCorpusContext = {},
): ReactViolation[] {
  const violations: ReactViolation[] = [];

  // Check for missing memoization in complex functional components
  if (config.requireMemoization && !component.renderHelper &&
      component.componentType === 'functional' &&
      component.complexity && component.complexity > 5) {
    violations.push({
      file: component.filePath,
      line: component.lineNumber,
      severity: 'high',
      message: `Consider memoizing component '${component.name}' for better performance`,
      componentName: component.name,
      rule: 'performance',
      violationType: 'performance',
      details: {
        complexity: component.complexity,
        componentType: component.componentType
      },
      suggestion: `Wrap component with React.memo() or convert to use React.memo`
    });
  }

  // Check for inline function props (causes re-renders).
  // Honest, per-element signal: any `on*` handler attribute whose value is an
  // inline arrow/function expression (`onClick={() => …}` / `onFocus={function
  // …}`), not a bare identifier reference (`onClick={handleClick}`). Read from
  // the AST-derived element details, so commented-out JSX never counts and the
  // finding anchors to the attribute's own line.
  //
  // The finding only holds when the *receiving* element is a memoized React
  // component: an inline function creates a fresh reference each render, which
  // defeats the receiver's memoization and forces a re-render. An intrinsic DOM
  // element (including a hyphenated custom element) is never memoized, so
  // `<button onClick={() => …}>` and `<my-element onFocus={…}>` cause no such
  // re-render and are excluded. The intrinsic discriminant is therefore part of
  // the handler-prop classifier itself, so it gates *every* handler prop, not
  // just `onClick` — the old check only ever looked at `onClick`, leaving an
  // inline `onFocus` on a component unflagged and an intrinsic receiver untested
  // for any non-`onClick` handler.
  // A fresh function only costs a render when the receiver is wrapped in
  // `memo` (react.dev, useCallback): memo compares props and skips the render
  // unless one changed, and an inline function is a new prop every time. A
  // plain component re-renders with its parent anyway, and an intrinsic
  // element is never memoized, so neither is reported.
  const isInlineHandler = (a: { name: string; valueKind: string }): boolean =>
    /^on[A-Z]/.test(a.name) && (a.valueKind === 'arrow' || a.valueKind === 'function');
  const memo = corpus.memoComponents ?? new Set<string>();
  for (const el of component.jsxElementDetails ?? []) {
    if (isIntrinsicElement(el.tagName) || !memo.has(el.tagName)) continue;
    for (const attr of el.attributes.filter(isInlineHandler)) {
      violations.push({
        file: component.filePath,
        line: attr.line,
        severity: 'high',
        message: `'${el.tagName}' is wrapped in memo, but '${component.name}' passes it an inline function as ${attr.name}: a new function on every render, so the memo never skips a render`,
        componentName: component.name,
        rule: 'performance',
        violationType: 'performance',
        suggestion: `Pass a stable function: define the ${attr.name} handler with useCallback in '${component.name}' (listing the values it reads as dependencies), or move it outside the component if it reads none.`,
      });
    }
  }

  return violations;
}

/**
 * Check for accessibility issues
 */
function checkAccessibility(component: ComponentMetadata): ReactViolation[] {
  const violations: ReactViolation[] = [];

  // Structured, AST-derived elements: JSX inside comments/strings is absent
  // (it is never a `jsx_element` node), and each element carries its own line.
  const elements = component.jsxElementDetails ?? [];
  if (elements.length === 0) return violations;

  // Per-element <img> alt check: flag only when a specific <img> opening tag
  // lacks an alt attribute. Anchored to the offending <img> element's line, not
  // the component declaration.
  const imgWithoutAlt = elements.find(el =>
    el.tagName === 'img' && !el.attributes.some(a => a.name === 'alt'));
  if (imgWithoutAlt) {
    violations.push({
      file: component.filePath,
      line: imgWithoutAlt.line,
      severity: 'severe',
      message: `Component '${component.name}' has an <img> element without an alt attribute`,
      componentName: component.name,
      rule: 'accessibility',
      violationType: 'accessibility',
      suggestion: 'All <img> elements should have descriptive alt attributes for screen readers'
    });
  }

  // A clickable static element, each one at its own line, judged as
  // eslint-plugin-jsx-a11y does: it needs an interactive role
  // (no-static-element-interactions), a keyboard handler beside onClick
  // (click-events-have-key-events) and tabIndex (interactive-supports-focus).
  // The message names only what this element lacks.
  for (const el of elements) {
    if (!STATIC_ELEMENTS.has(el.tagName) || !el.attributes.some((a) => a.name === 'onClick')) continue;
    const missing = missingForClickableStatic(el);
    if (missing.length === 0) continue;
    violations.push({
      file: component.filePath,
      line: el.line,
      severity: 'severe',
      message: `Component '${component.name}' has onClick on a <${el.tagName}> that keyboard and screen-reader users cannot operate: it lacks ${missing.join(', ')}.`,
      componentName: component.name,
      rule: 'accessibility',
      violationType: 'accessibility',
      suggestion: `Use a <button type="button">, which has the role, focus and keyboard activation built in; or add ${missing.join(', ')} to the <${el.tagName}>.`,
    });
  }

  return violations;
}

/** Elements with no role of their own, whose click handler needs one. */
const STATIC_ELEMENTS = new Set(['div', 'span', 'section']);

/** WAI-ARIA widget roles: a role that makes an element interactive. */
const INTERACTIVE_ROLES = new Set([
  'button', 'checkbox', 'combobox', 'gridcell', 'link', 'listbox', 'menu', 'menubar', 'menuitem',
  'menuitemcheckbox', 'menuitemradio', 'option', 'radio', 'radiogroup', 'scrollbar', 'searchbox',
  'slider', 'spinbutton', 'switch', 'tab', 'tablist', 'textbox', 'tree', 'treegrid', 'treeitem',
]);

/**
 * What a clickable static element lacks for keyboard and assistive-technology
 * users: an interactive role, a keyboard handler, a tab stop. A role given as an
 * expression cannot be judged and counts as present.
 * @param el - The element.
 * @returns The missing pieces, as the fix would write them; empty when it has all three.
 */
function missingForClickableStatic(el: JsxElementDetail): string[] {
  const attr = (name: string) => el.attributes.find((a) => a.name === name);
  const role = attr('role');
  const missing: string[] = [];
  if (!role || (role.valueKind === 'string' && !INTERACTIVE_ROLES.has((role.value ?? '').trim()))) missing.push('an interactive role (role="button")');
  if (!['onKeyDown', 'onKeyUp', 'onKeyPress'].some((h) => attr(h))) missing.push('a keyboard handler (onKeyDown for Enter and Space)');
  if (!attr('tabIndex')) missing.push('a tab stop (tabIndex={0})');
  return missing;
}

/**
 * Check for missing keys in list rendering
 */
function checkMissingKeys(component: ComponentMetadata): ReactViolation[] {
  // Each JSX element an iterator callback returns without a `key` prop, as the
  // scanner read it from the tree (eslint-plugin-react `jsx-key`), at its tag.
  return (component.unkeyedListElements ?? []).map((el) => ({
    file: component.filePath,
    line: el.line,
    column: el.column,
    severity: 'high' as const,
    message: `Component '${component.name}' renders a list without keys: the <${el.tagName}> returned from the ${el.iterator} callback has no \`key\` prop, so React cannot tell the items apart when the list changes.`,
    componentName: component.name,
    rule: 'performance',
    violationType: 'performance',
    suggestion: `Give the <${el.tagName}> a \`key\` that is stable and unique per item, such as an id from the data (\`key={item.id}\`). Use the array index only if the list never reorders, filters or inserts.`,
  }));
}

/** Mutable traversal state threaded through the cycle-detection recursion. */
interface CycleDetectionContext {
  componentTree: Map<string, Set<string>>;
  visited: Set<string>;
  recursionStack: Set<string>;
}

/** Recursively search for a cycle reachable from `component`. */
function findCycle(
  ctx: CycleDetectionContext,
  component: string,
  path: string[] = []
): string[] | null {
  if (ctx.recursionStack.has(component)) {
    return path.concat(component);
  }

  if (ctx.visited.has(component)) {
    return null;
  }

  ctx.visited.add(component);
  ctx.recursionStack.add(component);

  const dependencies = ctx.componentTree.get(component);
  if (dependencies) {
    for (const dep of dependencies) {
      const cycle = findCycle(ctx, dep, path.concat(component));
      if (cycle) {
        return cycle;
      }
    }
  }

  ctx.recursionStack.delete(component);
  return null;
}

/**
 * Check for circular dependencies between components
 * @param componentTree
 * @returns
 */
export function checkCircularDependencies(
  componentTree: Map<string, Set<string>>
): ReactViolation[] {
  const violations: ReactViolation[] = [];
  const ctx: CycleDetectionContext = {
    componentTree,
    visited: new Set<string>(),
    recursionStack: new Set<string>(),
  };

  // Check each component for cycles
  for (const [component] of componentTree) {
    const cycle = findCycle(ctx, component);
    if (cycle) {
      violations.push({
        file: 'component-dependencies',
        severity: 'high',
        message: `Circular dependency detected: ${cycle.join(' → ')}`,
        rule: 'complexity',
        violationType: 'complexity',
        suggestion: 'Refactor components to remove circular dependencies'
      });

      // Mark all components in cycle as visited to avoid duplicate reports
      cycle.forEach(c => ctx.visited.add(c));
    }
  }

  return violations;
}

/**
 * Next.js App Router convention-based error boundary files. These are function
 * components (not class components), so `component.hasErrorBoundary` is never
 * true for them — but they ARE error boundaries by convention.
 */
const NEXT_ERROR_BOUNDARY_BASENAMES = new Set([
  'error.tsx',
  'error.js',
  'error.jsx',
  'error.ts',
  'global-error.tsx',
  'global-error.js',
  'global-error.jsx',
  'global-error.ts'
]);

/**
 * Check for proper error boundary usage — the app-level authority for
 * `no-error-boundary`.
 *
 * Spec 55 R4: the per-component "complex component should be wrapped" check was
 * removed. It was unsound — a single root `<ErrorBoundary>` (class component
 * with `static getDerivedStateFromError`, recognized via `hasErrorBoundary`)
 * protects the whole tree, so flagging every complex/`useEffect` component as
 * "unwrapped" produced false positives. Whether a boundary exists is an
 * app-level fact, so it is decided here: if any boundary exists anywhere in the
 * app, no finding is emitted; only a boundary-less app of meaningful size is
 * flagged.
 * @param scanResults Per-file component scan results.
 * @returns Violations when a boundary-less app of meaningful size is found.
 */
export function checkErrorBoundaryUsage(scanResults: ComponentScanResult[]): ReactViolation[] {
  const violations: ReactViolation[] = [];

  // Find all components with error boundaries
  const componentsWithErrorBoundary = new Set<string>();
  for (const result of scanResults) {
    for (const component of result.components) {
      if (component.hasErrorBoundary) {
        componentsWithErrorBoundary.add(component.name);
      }
    }
  }

  // Next.js App Router convention error boundaries (app/error.tsx,
  // app/global-error.tsx, etc.) are function components, so they are never
  // flagged via `hasErrorBoundary`. Detect them by convention filename.
  const hasConventionErrorBoundary = scanResults.some((result) =>
    NEXT_ERROR_BOUNDARY_BASENAMES.has(basename(result.filePath))
  );

  // Check if there's at least one error boundary in the app
  if (componentsWithErrorBoundary.size === 0 && !hasConventionErrorBoundary) {
    const totalComponents = scanResults.reduce((sum, r) => sum + r.components.length, 0);
    
    const root = appRoot(scanResults);
    if (totalComponents > 10 && root) { // Only warn for apps with significant components
      violations.push({
        file: root.filePath,
        line: root.lineNumber,
        severity: 'severe',
        message: `No error boundaries found in the application: a render error anywhere below ${root.name} unmounts the whole tree`,
        componentName: root.name,
        rule: 'no-error-boundary',
        violationType: 'no-error-boundary',
        suggestion: `Wrap what ${root.name} renders in an error boundary: a class component with \`static getDerivedStateFromError\` (or \`componentDidCatch\`) that renders a fallback, ` +
          'or a library boundary such as react-error-boundary. One boundary at the root protects every component below it.'
      });
    }
  }
  
  return violations;
}

/**
 * The app's root component, where an app-level finding is anchored: among the
 * components no other component renders, the one rendering the most of the
 * project's components (a leaf page full of `<div>`s is not the root), then
 * the most elements of any kind.
 * @param scanResults Per-file component scan results.
 * @returns The root, or null when there are no components.
 */
function appRoot(scanResults: ComponentScanResult[]): ComponentMetadata | null {
  const all = scanResults.flatMap((r) => r.components.filter((c) => !c.renderHelper));
  const names = new Set(all.map((c) => c.name));
  const rendered = new Set(all.flatMap((c) => c.jsxElements ?? []));
  const tops = all.filter((c) => !rendered.has(c.name));
  const weight = (c: ComponentMetadata): [number, number] =>
    [new Set((c.jsxElements ?? []).filter((t) => t !== c.name && names.has(t))).size, c.jsxElements?.length ?? 0];
  let root: ComponentMetadata | null = null;
  for (const c of tops.length > 0 ? tops : all) {
    if (!root) { root = c; continue; }
    const [components, elements] = weight(c);
    const [rootComponents, rootElements] = weight(root);
    if (components > rootComponents || (components === rootComponents && elements > rootElements)) root = c;
  }
  return root;
}

/** Intrinsic element → wrapper component descriptor. */
interface RawElementWrapper {
  wrapperName: string;
  wrapperFile: string;
  /** How many other components render the wrapper (auto-detected only). */
  renders?: number;
  /** The `type` the wrapper's own element pins (`<input type="file">`): it
   *  stands in only for raw elements of that type. */
  pinnedType?: string;
}

/** A raw intrinsic-element usage awaiting threshold/violation emission. */
interface RawUsageLocation {
  element: string;
  componentName: string;
  filePath: string;
  line: number;
  wrapper: RawElementWrapper;
}

/**
 * Build the intrinsic-element → wrapper map, either from the user-provided
 * {@link ReactAnalyzerConfig.componentMap} or by auto-detecting the widely
 * rendered component named for each watch-list element.
 */
function buildRawElementWrapperMap(
  scanResults: ComponentScanResult[],
  config: ReactAnalyzerConfig,
  watchSet: Set<string>,
): Map<string, RawElementWrapper> {
  if (config.componentMap) {
    // User-provided overrides — trust them unconditionally
    return buildWrapperMapFromConfig(scanResults, config.componentMap);
  }

  return autoDetectWrapperMap(scanResults, watchSet, config.wrapperMinRenders ?? 2);
}

/** Build the wrapper map from user-provided {@link ReactAnalyzerConfig.componentMap}. */
function buildWrapperMapFromConfig(
  scanResults: ComponentScanResult[],
  componentMap: Record<string, string>,
): Map<string, RawElementWrapper> {
  const wrapperMap = new Map<string, RawElementWrapper>();

  for (const [element, wrapperName] of Object.entries(componentMap)) {
    // Try to locate the wrapper component's file in scan results
    let wrapperFile = 'unknown';
    for (const result of scanResults) {
      const match = result.components.find(c => c.name === wrapperName);
      if (match) { wrapperFile = match.filePath; break; }
    }
    wrapperMap.set(element, { wrapperName, wrapperFile });
  }

  return wrapperMap;
}

/**
 * In how many files some component renders each component name. Files, not
 * components: a one-off table whose two renderers sit side by side in one
 * onboarding step is not what the project uses everywhere.
 */
function renderCounts(scanResults: ComponentScanResult[]): Map<string, number> {
  return new Map([...renderingFiles(scanResults)].map(([tag, seen]) => [tag, seen.size]));
}

/**
 * The files rendering each declaration, as `declaringFile::name`: a tag a file
 * imports counts toward the component its import resolves to, and a tag it
 * declares toward itself. A default import whose module's default no export
 * fact records (a run that read none for it) counts toward that file's one
 * exported component, else the one the tag names. Any other tag is not
 * attributed.
 */
function attributedRenders(scanResults: ComponentScanResult[]): Map<string, Set<string>> {
  const declared = new Set(scanResults.flatMap((r) => r.components.map((c) => `${r.filePath}::${c.name}`)));
  const soleExport = new Map<string, string>();
  for (const r of scanResults) {
    const exported = r.components.filter((c) => c.isExported);
    if (exported.length === 1) soleExport.set(r.filePath, exported[0].name);
  }
  const out = new Map<string, Set<string>>();
  for (const result of scanResults) {
    const own = new Set(result.components.map((c) => c.name));
    for (const component of result.components) {
      for (const tag of new Set(component.jsxElements ?? [])) {
        if (tag === component.name) continue;
        const imp = result.imports?.find((i) => i.name === tag);
        let key: string | undefined;
        if (!imp) key = own.has(tag) ? `${result.filePath}::${tag}` : undefined;
        else if (imp.imported === 'default') {
          const sole = imp.candidates?.find((f) => soleExport.has(f));
          const named = imp.candidates?.find((f) => declared.has(`${f}::${tag}`));
          key = sole !== undefined ? `${sole}::${soleExport.get(sole)}` : named !== undefined ? `${named}::${tag}` : undefined;
        } else {
          const name = imp.imported ?? tag;
          const file = imp.candidates?.find((f) => declared.has(`${f}::${name}`));
          key = file === undefined ? undefined : `${file}::${name}`;
        }
        if (key === undefined) continue;
        let seen = out.get(key);
        if (!seen) out.set(key, (seen = new Set()));
        seen.add(result.filePath);
      }
    }
  }
  return out;
}

/** The files in which some component renders each component name. */
function renderingFiles(scanResults: ComponentScanResult[]): Map<string, Set<string>> {
  const files = new Map<string, Set<string>>();
  for (const result of scanResults) {
    for (const component of result.components) {
      for (const tag of new Set(component.jsxElements ?? [])) {
        if (tag === component.name) continue;
        let seen = files.get(tag);
        if (!seen) files.set(tag, (seen = new Set()));
        seen.add(component.filePath);
      }
    }
  }
  return files;
}

/** The string `type` a component's own `<element>` pins, if every one it renders pins the same. */
function pinnedTypeOf(component: ComponentScanResult['components'][number], element: string): string | undefined {
  const types = new Set(
    (component.jsxElementDetails ?? [])
      .filter((d) => d.tagName === element)
      .map((d) => d.attributes.find((a) => a.name === 'type'))
      .map((a) => (a?.valueKind === 'string' ? a.value : undefined)),
  );
  if (types.size !== 1) return undefined;
  const [only] = types;
  return only;
}

/**
 * Auto-detect each watched element's wrapper: an exported component that
 * renders the element, is named for it (`Button`, `TextArea`, `DataTable`) and
 * is rendered in at least `minRenders` files. The most widely rendered one
 * wins, the shorter name on a tie. A name several exported components share
 * counts each one's attributed renders (the imports that reach it), and two
 * reaching the floor are a tie: neither is the wrapper. A component named for
 * something else (a password pair, a one-off button that opens a dialog) or
 * barely used is not "what this project uses" for that element.
 */
function autoDetectWrapperMap(
  scanResults: ComponentScanResult[],
  watchSet: Set<string>,
  minRenders: number,
): Map<string, RawElementWrapper> {
  const wrapperMap = new Map<string, RawElementWrapper>();
  const renders = renderCounts(scanResults);
  const attributed = attributedRenders(scanResults);
  // A name two exported components carry (a UI `Table` and a docs `Table`)
  // counts only the renders whose import names the declaring file; the one
  // reaching the floor is the wrapper, and two reaching it are a tie.
  const declaring = new Map<string, Set<string>>();
  for (const result of scanResults) {
    for (const c of result.components) {
      if (!c.isExported) continue;
      const files = declaring.get(c.name) ?? new Set<string>();
      files.add(result.filePath);
      declaring.set(c.name, files);
    }
  }

  for (const result of scanResults) {
    for (const component of result.components) {
      if (!component.isExported || !component.jsxElements) continue;
      const lowerName = component.name.toLowerCase();
      for (const element of new Set(component.jsxElements)) {
        if (!watchSet.has(element) || !lowerName.endsWith(element)) continue;
        const rivals = [...(declaring.get(component.name) ?? [])].filter((f) => f !== result.filePath);
        // Alone, a component counts every render of its tag and every import reaching it under another
        // name (`export { Button as KitButton }`); beside a rival, only the imports reaching it.
        const reaching = attributed.get(`${result.filePath}::${component.name}`)?.size ?? 0;
        const count = rivals.length === 0 ? Math.max(renders.get(component.name) ?? 0, reaching) : reaching;
        if (count < minRenders) continue;
        if (rivals.some((f) => (attributed.get(`${f}::${component.name}`)?.size ?? 0) >= minRenders)) continue;
        const existing = wrapperMap.get(element);
        const better = !existing
          || count > (existing.renders ?? 0)
          || (count === existing.renders && component.name.length < existing.wrapperName.length);
        if (better) {
          wrapperMap.set(element, {
            wrapperName: component.name,
            wrapperFile: result.filePath,
            renders: count,
            pinnedType: pinnedTypeOf(component, element),
          });
        }
      }
    }
  }

  return wrapperMap;
}

/** `<input type>`s that make a control of their own, which a text-field wrapper does not stand in for. */
const OTHER_CONTROL_TYPES = new Set(['checkbox', 'radio', 'range', 'file', 'color', 'hidden', 'submit', 'reset', 'button', 'image']);

/** The string value of an element's `type` attribute, if it has one. */
function typeAttribute(detail: { attributes: { name: string; valueKind: string; value?: string }[] }): string | undefined {
  const type = detail.attributes.find((a) => a.name === 'type');
  return type?.valueKind === 'string' ? type.value : undefined;
}

/** True when the element's string `role` makes it another control (`<button role="switch">`, `<table role="presentation">`). */
function changesRole(detail: { attributes: { name: string; valueKind: string; value?: string }[] }, element: string): boolean {
  const role = detail.attributes.find((a) => a.name === 'role');
  return role?.valueKind === 'string' && !!role.value && role.value !== element;
}

/**
 * The wrapper's kit, as `file::component::element`: the reusable components
 * (rendered in at least `minRenders` files and at least one, one of them
 * outside the component's directory) declared in the wrapper's own
 * directory, for each element they render that has a wrapper there
 * (`Dialog`'s close button, `Menu`'s trigger, `BigButton` beside `Button`).
 * A private helper declared in such a component's file belongs with it.
 * Those are the project's primitives, where raw elements belong, as ESLint
 * setups that ban raw elements exempt the design-system folder. A screen in
 * the same folder is rendered once, so it is not part of the kit.
 */
function kitComponents(
  scanResults: ComponentScanResult[],
  wrapperMap: Map<string, RawElementWrapper>,
  minRenders: number,
): Set<string> {
  const renderedIn = renderingFiles(scanResults);
  // Reused from elsewhere: rendered in enough files, one of them outside the
  // component's own directory. A feature folder's components are rendered
  // only by their neighbours; a kit's are consumed by the rest of the app.
  const reused = (c: { name: string; filePath: string }) => {
    const files = [...(renderedIn.get(c.name) ?? [])];
    return files.length >= Math.max(1, minRenders) && files.some((f) => dirname(f) !== dirname(c.filePath));
  };
  const kit = new Set<string>();
  for (const result of scanResults) {
    // A private helper (`RowButton` inside DataTable.tsx) is part of the
    // reused component its file exports, so it shares that file's membership.
    const kitFile = result.components.some((c) => c.isExported && reused(c));
    for (const c of result.components) {
      if (!reused(c) && !(kitFile && !c.isExported)) continue;
      for (const element of new Set(c.jsxElements ?? [])) {
        const wrapper = wrapperMap.get(element);
        if (wrapper && dirname(c.filePath) === dirname(wrapper.wrapperFile)) kit.add(`${c.filePath}::${c.name}::${element}`);
      }
    }
  }
  return kit;
}

/**
 * Count raw intrinsic-element usages across components and collect their
 * locations, skipping the wrapper component's own definition, the components
 * of its kit, and elements whose `role` makes them another control.
 */
function collectRawElementUsages(
  scanResults: ComponentScanResult[],
  watchSet: Set<string>,
  wrapperMap: Map<string, RawElementWrapper>,
  kit: ReadonlySet<string> = new Set(),
): { rawUsageCounts: Map<string, number>; rawUsageLocations: RawUsageLocation[] } {
  const rawUsageCounts = new Map<string, number>();
  const rawUsageLocations: RawUsageLocation[] = [];

  for (const result of scanResults) {
    for (const component of result.components) {
      if (!component.jsxElements) continue;

      for (const jsxEl of new Set(component.jsxElements)) {
        const wrapper = wrapperMap.get(jsxEl);
        if (!watchSet.has(jsxEl) || !wrapper) continue;

        // Don't flag the wrapper component itself, or another component of its kit.
        if (component.name === wrapper.wrapperName &&
            component.filePath === wrapper.wrapperFile) {
          continue;
        }
        if (kit.has(`${component.filePath}::${component.name}::${jsxEl}`)) continue;

        // Anchor to the raw element's own line (first occurrence in the
        // component), not the component declaration. A wrapper that pins a
        // `type` stands in only for raw elements of that type; one that pins
        // none is a text field, not a checkbox, slider or file picker; and an
        // element whose `role` makes it another control is not one the wrapper stands in for.
        const uses = component.jsxElementDetails?.filter((d) => d.tagName === jsxEl) ?? [];
        const plain = uses.filter((d) => !changesRole(d, jsxEl) && (wrapper.pinnedType
          ? typeAttribute(d) === wrapper.pinnedType
          : !(jsxEl === 'input' && OTHER_CONTROL_TYPES.has(typeAttribute(d) ?? ''))));
        if (uses.length > 0 && plain.length === 0) continue;
        const detail = plain[0];
        if (wrapper.pinnedType && !detail) continue;

        rawUsageCounts.set(jsxEl, (rawUsageCounts.get(jsxEl) || 0) + 1);
        rawUsageLocations.push({
          element: jsxEl,
          componentName: component.name,
          filePath: component.filePath,
          line: detail?.line ?? component.lineNumber ?? 0,
          wrapper,
        });
      }
    }
  }

  return { rawUsageCounts, rawUsageLocations };
}

/**
 * Check for raw intrinsic element usage when project-defined wrappers exist (Spec 10 R4).
 *
 * Auto-detects each watched element's wrapper (the exported component named for it
 * that the most other components render) and flags raw usages of that element outside
 * the wrapper's definition. A {@link ReactAnalyzerConfig.componentMap} overrides
 * auto-detection, making every raw usage a finding.
 * @param scanResults - Every scanned file's components.
 * @param config - The react analyzer settings (watch list, componentMap, minimums).
 * @param projectRoot - The project root, to print the wrapper's path relative to it;
 *   omitted, the path is printed as scanned.
 * @returns One finding per component that renders a watched element raw.
 */
export function checkRawElements(
  scanResults: ComponentScanResult[],
  config: ReactAnalyzerConfig,
  projectRoot?: string,
): ReactViolation[] {
  return withRuleTiming('raw-element', () => {
    const violations: ReactViolation[] = [];

    const watchList = config.rawElementWatchList ?? ['button', 'input', 'select', 'textarea', 'table'];
    const watchSet = new Set(watchList);

    // ── Phase 1: Build wrapper map ─────────────────────────────────────────
    const wrapperMap = buildRawElementWrapperMap(scanResults, config, watchSet);
    if (wrapperMap.size === 0) return violations;

    // ── Phase 2: Count raw usages and collect locations ────────────────────
    const { rawUsageCounts, rawUsageLocations } =
      collectRawElementUsages(scanResults, watchSet, wrapperMap,
        config.componentMap ? new Set() : kitComponents(scanResults, wrapperMap, config.wrapperMinRenders ?? 2));

    // ── Phase 3: Emit violations ──────────────────────────────────────────
    const minUsages = config.wrapperMinUsages ?? 5;
    const severity: 'high' = 'high';

    for (const loc of rawUsageLocations) {
      const count = rawUsageCounts.get(loc.element) || 0;
      if (count < minUsages) continue;
      const { wrapperName, wrapperFile, renders, pinnedType } = loc.wrapper;
      const shownFile = projectRoot ? relative(projectRoot, wrapperFile) : wrapperFile;
      const tag = pinnedType ? `<${loc.element} type="${pinnedType}">` : `<${loc.element}>`;
      const usedBy = renders ? `, rendered in ${renders} files` : '';

      violations.push({
        file: loc.filePath,
        line: loc.line,
        severity,
        message: `raw \`${tag}\` — this project uses \`${wrapperName}\` (${shownFile}${usedBy})`,
        componentName: loc.componentName,
        rule: 'raw-element',
        violationType: 'raw-element',
        suggestion:
          `Render <${wrapperName}> here instead of a raw ${tag}. If it needs something ${wrapperName} cannot do, ` +
          `extend ${wrapperName} rather than bypassing it. If ${wrapperName} is not this project's general ${tag}, ` +
          `name the right one in the react analyzer's componentMap (e.g. {"${loc.element}": "${wrapperName}"}).`,
        resolution: {
          action: 'use-wrapper',
          summary: `Replace raw ${tag} in ${loc.componentName} with the project's <${wrapperName}> component (${shownFile}).`,
          symbols: [wrapperName],
          files: [loc.filePath, wrapperFile],
          lines: [loc.line],
        },
      });
    }

    return violations;
  });
}
