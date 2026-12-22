/**
 * React Component Analyzer
 * Analyzes React components for best practices, performance issues, and common violations
 */

import {
  AnalyzerResult,
  ReactViolation,
  ReactAnalyzerConfig,
  ComponentMetadata,
  ComponentScanResult,
  JsxElementDetail
} from '../types.js';
import { withRuleTiming } from './ruleTiming.js';
import { basename } from 'node:path';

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
  rawElementWatchList: ['button', 'input', 'select', 'textarea', 'table']
};

/**
 * Analyze a single component for violations
 * @param component
 * @param config
 * @param scanResult
 * @returns
 */
export function analyzeComponent(
  component: ComponentMetadata,
  config: ReactAnalyzerConfig,
  scanResult: ComponentScanResult
): ReactViolation[] {
  const violations: ReactViolation[] = [];

  violations.push(...checkComponentComplexity(component, config));

  // Check hooks rules for functional components
  if (config.checkHooksRules && component.hooks && component.hooks.length > 0) {
    violations.push(...checkHooksRules(component));
  }

  // Check for missing props validation (TypeScript users might skip this)
  violations.push(...checkPropsValidation(component, config));

  // NOTE: per-component `no-error-boundary` is intentionally NOT emitted here.
  // A complex component is only missing an error boundary if NO boundary exists
  // anywhere in the app — which is an app-level fact, not a per-component one.
  // It is checked in `checkErrorBoundaryUsage` (Spec 55 R4).

  // Check for performance issues
  if (config.checkUnnecessaryRerenders) {
    violations.push(...checkPerformanceIssues(component, config));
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
  return [{
    file: component.filePath,
    line: component.lineNumber,
    severity: 'high',
    message: `Component '${component.name}' has high complexity (${component.complexity})`,
    componentName: component.name,
    rule: 'complexity',
    violationType: 'complexity',
    details: {
      currentComplexity: component.complexity,
      maxComplexity: config.maxComponentComplexity
    },
    suggestion: 'Consider breaking this component into smaller, more focused components'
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
  // If TypeScript props are defined, consider it validated
  if (component.props && component.props.length > 0) {
    return true;
  }
  
  // Could also check for PropTypes usage, but TypeScript is preferred
  return false;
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
  config: ReactAnalyzerConfig
): ReactViolation[] {
  const violations: ReactViolation[] = [];

  // Check for missing memoization in complex functional components
  if (config.requireMemoization &&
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
  const isInlineHandler = (a: { name: string; valueKind: string }): boolean =>
    /^on[A-Z]/.test(a.name) && (a.valueKind === 'arrow' || a.valueKind === 'function');
  const handlerElement = (component.jsxElementDetails ?? []).find(el =>
    !isIntrinsicElement(el.tagName) && el.attributes.some(isInlineHandler));
  if (handlerElement) {
    const attr = handlerElement.attributes.find(isInlineHandler)!;
    violations.push({
      file: component.filePath,
      line: attr.line,
      severity: 'high',
      message: `Component '${component.name}' passes an inline function prop (${attr.name}) causing unnecessary re-renders`,
      componentName: component.name,
      rule: 'performance',
      violationType: 'performance',
      suggestion: 'Use useCallback to memoize event handlers passed as props'
    });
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
    
    if (totalComponents > 10) { // Only warn for apps with significant components
      violations.push({
        file: 'app-level',
        line: 1,
        severity: 'severe',
        message: 'No error boundaries found in the application',
        rule: 'no-error-boundary',
        violationType: 'no-error-boundary',
        suggestion: 'Add at least one error boundary component to handle unexpected errors gracefully'
      });
    }
  }
  
  return violations;
}

/** Intrinsic element → wrapper component descriptor. */
interface RawElementWrapper {
  wrapperName: string;
  wrapperFile: string;
}

/** A raw intrinsic-element usage awaiting threshold/violation emission. */
interface RawUsageLocation {
  element: string;
  componentName: string;
  filePath: string;
  line: number;
  wrapperName: string;
  wrapperFile: string;
}

/**
 * Build the intrinsic-element → wrapper map, either from the user-provided
 * {@link ReactAnalyzerConfig.componentMap} or by auto-detecting exported
 * components whose rendered root is a single watch-list intrinsic element.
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

  // Auto-detect: an exported component whose jsxElements contains exactly one
  // watch-list intrinsic element (the thing being wrapped).
  return autoDetectWrapperMap(scanResults, watchSet);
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

/** Auto-detect wrappers from exported components rendering a single watch-list element. */
function autoDetectWrapperMap(
  scanResults: ComponentScanResult[],
  watchSet: Set<string>,
): Map<string, RawElementWrapper> {
  const wrapperMap = new Map<string, RawElementWrapper>();

  for (const result of scanResults) {
    for (const component of result.components) {
      if (!component.isExported) continue;
      if (!component.jsxElements || component.jsxElements.length === 0) continue;

      // Filter to intrinsic elements (lowercase-first-character tag names)
      const intrinsicElements = component.jsxElements.filter(el => {
        const firstChar = el.charAt(0);
        return firstChar === firstChar.toLowerCase() && firstChar !== firstChar.toUpperCase();
      });

      // A single intrinsic from the watch list → wrapper candidate
      if (intrinsicElements.length === 1 && watchSet.has(intrinsicElements[0])) {
        const element = intrinsicElements[0];
        // Pick the shortest-name wrapper when multiple candidates exist
        const existing = wrapperMap.get(element);
        if (!existing || component.name.length < existing.wrapperName.length) {
          wrapperMap.set(element, {
            wrapperName: component.name,
            wrapperFile: result.filePath
          });
        }
      }
    }
  }

  return wrapperMap;
}

/**
 * Count raw intrinsic-element usages across components and collect their
 * locations, skipping the wrapper component's own definition.
 */
function collectRawElementUsages(
  scanResults: ComponentScanResult[],
  watchSet: Set<string>,
  wrapperMap: Map<string, RawElementWrapper>,
): { rawUsageCounts: Map<string, number>; rawUsageLocations: RawUsageLocation[] } {
  const rawUsageCounts = new Map<string, number>();
  const rawUsageLocations: RawUsageLocation[] = [];

  for (const result of scanResults) {
    for (const component of result.components) {
      if (!component.jsxElements) continue;

      for (const jsxEl of component.jsxElements) {
        if (!watchSet.has(jsxEl) || !wrapperMap.has(jsxEl)) continue;

        const wrapper = wrapperMap.get(jsxEl)!;

        // Don't flag the wrapper component itself
        if (component.name === wrapper.wrapperName &&
            component.filePath === wrapper.wrapperFile) {
          continue;
        }

        rawUsageCounts.set(jsxEl, (rawUsageCounts.get(jsxEl) || 0) + 1);
        // Anchor to the raw element's own line (first occurrence in the
        // component), not the component declaration.
        const detail = component.jsxElementDetails?.find(d => d.tagName === jsxEl);
        rawUsageLocations.push({
          element: jsxEl,
          componentName: component.name,
          filePath: component.filePath,
          line: detail?.line ?? component.lineNumber ?? 0,
          wrapperName: wrapper.wrapperName,
          wrapperFile: wrapper.wrapperFile,
        });
      }
    }
  }

  return { rawUsageCounts, rawUsageLocations };
}

/**
 * Check for raw intrinsic element usage when project-defined wrappers exist (Spec 10 R4).
 *
 * Auto-detects wrapper components (exported components whose rendered root is a single
 * intrinsic element from the watch list) and flags raw usages of that element outside
 * the wrapper's definition. A {@link ReactAnalyzerConfig.componentMap} overrides
 * auto-detection, making every raw usage a finding.
 * @param config
 * @param scanResults
 * @returns
 */
export function checkRawElements(
  scanResults: ComponentScanResult[],
  config: ReactAnalyzerConfig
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
      collectRawElementUsages(scanResults, watchSet, wrapperMap);

    // ── Phase 3: Emit violations ──────────────────────────────────────────
    const minUsages = config.wrapperMinUsages ?? 5;
    const severity: 'high' = 'high';

    for (const loc of rawUsageLocations) {
      const count = rawUsageCounts.get(loc.element) || 0;
      if (count < minUsages) continue;

      violations.push({
        file: loc.filePath,
        line: loc.line,
        severity,
        message: `raw \`<${loc.element}>\` — this project uses \`${loc.wrapperName}\` (${loc.wrapperFile})`,
        componentName: loc.componentName,
        rule: 'raw-element',
        violationType: 'raw-element',
        suggestion: `Replace raw <${loc.element}> with the project's <${loc.wrapperName}> component`,
        resolution: {
          action: 'use-wrapper',
          summary: `Replace raw <${loc.element}> in ${loc.componentName} with the project's <${loc.wrapperName}> component (${loc.wrapperFile}).`,
          symbols: [loc.wrapperName],
          files: [loc.filePath, loc.wrapperFile],
          lines: [loc.line],
        },
      });
    }

    return violations;
  });
}
