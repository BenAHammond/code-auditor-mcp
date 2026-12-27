/**
 * Spec 68 §3.2 — the three function-index-servable conventions rules, migrated
 * to `analyze(ctx)`.
 *
 * The conventions analyzer is index-backed: it never walked an AST, it queried
 * the SQLite `conventions` + `functions` + `function_calls` tables. Its three
 * function-index-servable detectors are a clean reduction over the
 * `mined-conventions` corpus fact plus the `function-index` fact that fed it:
 *
 *   - usage-pair — a function that calls the antecedent but not the consequent
 *     of a mined pair (reads `function-index` call sets + the mined pairs).
 *   - error-handling — a function whose detected error-handling shape differs
 *     from its directory's dominant shape.
 *   - naming — an exported symbol whose casing differs from its directory+kind's
 *     dominant casing.
 *   - export-shape — an exported symbol whose export form (default vs named)
 *     differs from its directory's dominant form (reads `export-form`).
 *
 * The detection logic is re-homed verbatim from `UniversalConventionsAnalyzer`'s
 * `detectUsagePairForConvention` / `detectErrorHandlingForRow` /
 * `detectNamingForRow` / `detectExportShapeForRow` (and its `buildCallMaps` /
 * `buildDirShapes` / `buildDirKindCases` / `classifyExportKind` /
 * `buildDirForms` helpers). The DB-assigned `id` becomes the array index; the
 * finding anchors to `(file, line)` and never to the id, so the numbering is a
 * key only.
 *
 * `import-form` reads the `import-form` fact (regex-parsed source, not the AST
 * `imports` fact) plus the `function-index` file set: the legacy detector read
 * `SELECT DISTINCT file_path FROM functions`, so a file with imports but no
 * indexed function is never checked. The error-handling `cannot-fire` diagnostic
 * (a non-TS/JS body) has no `analyze` channel — §8 derives coverage states, so
 * the diagnostic folds into that, not into findings.
 */

import { isReceiverPairKey, unansweredReceivers } from '../../conventions/receiverPairs.js';
import { declareNeeds } from '../languageCoverage.js';
import * as path from 'path';
import type { RuleDefinition, Finding, MinedConvention } from '../types.js';
import type { FunctionIndexFact } from '../../facts/functionIndex.js';
import type { ExportFormFact, ImportFormFact } from '../../facts/imports.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { companionCalls, detectCase, hasNonLatinChars, recase } from '../../core/conventionSignals.js';

const DISMISS = 'dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).';

/** What an import of `source` looks like in each form, for the suggestion. */
function importFormExample(form: string, source: string): string {
  switch (form) {
    case 'namespace': return `\`import * as name from '${source}'\``;
    case 'named': return `\`import { a, b } from '${source}'\``;
    case 'default': return `\`import name from '${source}'\``;
    case 'require': return `\`const name = require('${source}')\``;
    case 'side-effect': return `\`import '${source}'\``;
    default: return `the ${form} form`;
  }
}

/** The shared declaration for the three function-index-servable rules. */
const CONVENTION_NEEDS = declareNeeds({
  typescript: { reads: ['function-index', 'mined-conventions'] },
  go: { reads: ['function-index', 'mined-conventions'] },
});
type ConventionNeeds = typeof CONVENTION_NEEDS;

/** `naming` compares exported symbols' casing; in Go every exported name is
 *  capitalized by definition, so there is no casing choice to compare. */
const NAMING_NEEDS = declareNeeds({
  typescript: { reads: ['function-index', 'mined-conventions'] },
  go: { inapplicable: 'case-is-visibility' },
});
type NamingNeeds = typeof NAMING_NEEDS;

const META = RULE_REGISTRY;

/** Build the `(exemplar: file:line)` suffix shared across convention messages. */
function exemplarRef(conv: {
  exemplar_file: string | null;
  exemplar_line: number | null;
}): string {
  return conv.exemplar_file
    ? ` (exemplar: ${conv.exemplar_file}${conv.exemplar_line ? `:${conv.exemplar_line}` : ''})`
    : '';
}

/** The caller→callees and callee→callers maps, keyed by the function's array
 *  index (re-homes `buildCallMaps`). */
function buildCallMaps(facts: readonly FunctionIndexFact[]): {
  callerCalls: Map<number, Set<string>>;
  antecedentCallers: Map<string, Set<number>>;
} {
  const callerCalls = new Map<number, Set<string>>();
  const antecedentCallers = new Map<string, Set<number>>();
  facts.forEach((f, i) => {
    const callees = new Set(f.functionCalls);
    callerCalls.set(i, callees);
    for (const callee of f.functionCalls) {
      const callers = antecedentCallers.get(callee);
      if (callers) callers.add(i);
      else antecedentCallers.set(callee, new Set([i]));
    }
  });
  return { callerCalls, antecedentCallers };
}

/** The convention rows whose domain matches, in the order the corpus fact carries. */
function conventionsOf(conventions: readonly MinedConvention[], domain: MinedConvention['domain']): MinedConvention[] {
  return conventions.filter((c) => c.domain === domain);
}

// ── usage-pair ──────────────────────────────────────────────────────────────

function detectUsagePair(findings: Finding[], facts: readonly FunctionIndexFact[], conventions: readonly MinedConvention[]): void {
  const { callerCalls, antecedentCallers } = buildCallMaps(facts);
  const funcById = new Map<number, FunctionIndexFact>(facts.map((f, i) => [i, f]));
  const callsOf = companionCalls(
    facts.map((f, i) => ({ id: i, name: f.name, file_path: f.file })),
    callerCalls,
  );

  for (const conv of conventionsOf(conventions, 'usage-pair')) {
    if (!conv.antecedent || !conv.consequent) continue;
    if (isReceiverPairKey(conv.antecedent) && isReceiverPairKey(conv.consequent)) {
      detectReceiverPair(findings, facts, conv, callerCalls);
      continue;
    }
    const antecedent = conv.antecedent;
    const consequent = conv.consequent;
    const callerIds = antecedentCallers.get(antecedent);
    if (!callerIds || callerIds.size === 0) continue;

    for (const cid of callerIds) {
      if (!callsOf(cid, antecedent).has(consequent)) {
        const func = funcById.get(cid);
        if (!func) continue;
        // Its callers make the companion call for it: `saveLocked` runs under
        // the `s.mu.Lock` every caller takes. Judged by the call graph.
        if (metByEveryCaller(cid, antecedent, consequent, facts, callerCalls, callsOf)) continue;

        const pct = Math.round(conv.confidence * 100);
        findings.push({
          ruleId: 'conventions/usage-pair',
          severity: 'high',
          message:
            `${pct}% of \`${antecedent}\` callers also call \`${consequent}\` — ` +
            `this function calls \`${antecedent}\` without \`${consequent}\`${exemplarRef(conv)}`,
          file: func.file,
          line: func.line,
          column: 1,
          symbol: func.name,
          resolution: {
            action: 'call-companion',
            summary: `Add a call to the companion function \`${consequent}\` in \`${func.name}\` — ${pct}% of \`${antecedent}\` callers also call it.`,
            symbols: [consequent, antecedent],
            files: [func.file],
            lines: [func.line],
          },
        });
      }
    }
  }
}

/**
 * A receiver-bound pair (`.Lock` → `.Unlock`): report a function that calls
 * the antecedent on a value and never the consequent on that same value, once
 * per function. Exempt: a function named after the antecedent (`lock()` wraps
 * `s.mu.Lock()` and leaves the lock to its caller), and one whose every
 * in-package caller makes the consequent call itself.
 */
function detectReceiverPair(
  findings: Finding[],
  facts: readonly FunctionIndexFact[],
  conv: MinedConvention,
  callerCalls: ReadonlyMap<number, ReadonlySet<string>>,
): void {
  const antecedent = conv.antecedent!.slice(1);
  const consequent = conv.consequent!.slice(1);
  const pct = Math.round(conv.confidence * 100);
  facts.forEach((func, id) => {
    const receivers = unansweredReceivers(func.functionCalls, new Set(func.usedImports), antecedent, consequent);
    if (receivers.length === 0) return;
    const own = (func.name.split('.').pop() ?? func.name).toLowerCase();
    if (own.endsWith(antecedent.toLowerCase())) return;
    if (callersMakeMethodCall(id, consequent, facts, callerCalls)) return;
    const site = `${receivers[0]}.${antecedent}`;
    findings.push({
      ruleId: 'conventions/usage-pair',
      severity: 'high',
      message:
        `${pct}% of functions that call \`.${antecedent}()\` on a value release it with a deferred \`.${consequent}()\` — ` +
        `this function calls \`${site}()\` without \`${receivers[0]}.${consequent}()\`${exemplarRef(conv)}`,
      file: func.file,
      line: func.line,
      column: 1,
      symbol: func.name,
      resolution: {
        action: 'call-companion',
        summary: `Call \`${receivers[0]}.${consequent}()\` in \`${func.name}\` (usually deferred right after \`${site}()\`).`,
        symbols: [`.${consequent}`, `.${antecedent}`],
        files: [func.file],
        lines: [func.line],
      },
    });
  });
}

/** Does every in-package caller of function `id` call `.method()` on some value? */
function callersMakeMethodCall(
  id: number,
  method: string,
  facts: readonly FunctionIndexFact[],
  callerCalls: ReadonlyMap<number, ReadonlySet<string>>,
): boolean {
  const fn = facts[id];
  const dir = path.dirname(fn.file);
  const name = fn.name.split('.').pop() ?? fn.name;
  const callers: number[] = [];
  for (const [caller, calls] of callerCalls) {
    if (caller === id || path.dirname(facts[caller].file) !== dir) continue;
    if ([...calls].some((c) => (c.split('.').pop() ?? c) === name)) callers.push(caller);
  }
  return callers.length > 0 && callers.every((caller) =>
    [...(callerCalls.get(caller) ?? [])].some((c) => c.endsWith(`.${method}`)));
}

// ── error-handling ──────────────────────────────────────────────────────────

function buildDirShapes(conventions: readonly MinedConvention[]): Map<string, MinedConvention> {
  const dirShapes = new Map<string, MinedConvention>();
  for (const conv of conventionsOf(conventions, 'error-handling')) {
    const dir = conv.directory ?? '.';
    if (!conv.pattern) continue;
    dirShapes.set(dir, conv);
  }
  return dirShapes;
}

/** How each error-handling shape is written, as an instruction. */
const WRITE_SHAPE: Readonly<Record<string, string>> = {
  'propagate': 'return the error to the caller (`return …, err`, or wrapped with `fmt.Errorf("…: %w", err)`)',
  'opaque-wrap': 'return a new error that describes it',
  'panic': 'panic with it',
  'try-catch': 'await the call inside `try { … } catch (err) { … }`',
  'promise-catch': 'handle it with `.catch((err) => …)` on the promise',
  'if-err': 'check the returned error with `if (err) …`',
};

/** When the minority shape is the right one, so the agent knows what to dismiss. */
const SHAPE_EXCEPTION: Readonly<Record<string, string>> = {
  'panic': 'A panic is right only for a programming error that cannot happen at run time; if that is the case here, say so in a comment and dismiss',
  'promise-catch': 'If the promise cannot be awaited here (a callback that is not async), the chain is right; dismiss',
};

/**
 * The fix for a function whose error handling differs from its directory's.
 * @param pattern - The directory's dominant shape.
 * @param shape - This function's shape.
 * @returns The instruction, with the case where the difference is right.
 */
export function errorHandlingFix(pattern: string, shape: string): string {
  const write = WRITE_SHAPE[pattern] ?? `handle the error the \`${pattern}\` way`;
  const exception = SHAPE_EXCEPTION[shape] ?? 'If this function must handle its error differently, dismiss';
  return `Do what the rest of the directory does: ${write}, as the exemplar does. ` +
    `${exception} this finding with that reason (\`code-audit dismiss <fingerprint> --reason "…"\`).`;
}

function detectErrorHandling(findings: Finding[], facts: readonly FunctionIndexFact[], conventions: readonly MinedConvention[]): void {
  const dirShapes = buildDirShapes(conventions);

  for (const fact of facts) {
    const shape = fact.errorHandlingShape;
    if (!shape) continue; // no error handling, or a language whose shapes are not read

    const directory = path.dirname(fact.file) || '.';
    const conv = dirShapes.get(directory);
    if (!conv) continue;

    if (shape === conv.pattern) continue; // matches convention

    // Name the population explicitly: `support`/`total_cases` are the dominant
    // shape's count and the count of all functions-with-error-handling in this
    // directory (`errorHandlingShape` non-null). A bare `confidence`
    // percentage would be computed over exactly that filtered population — an
    // opaque figure the reader can't size — so the raw counts stand in its place.
    findings.push({
      ruleId: 'conventions/error-handling',
      severity: 'high',
      message:
        `${conv.support} of ${conv.total_cases} error-handling functions in \`${directory}/\` use ` +
        `\`${conv.pattern}\` — this function uses \`${shape}\`${exemplarRef(conv)}`,
      suggestion: errorHandlingFix(conv.pattern ?? shape, shape),
      file: fact.file,
      line: fact.line,
      column: 1,
      symbol: fact.name,
    });
  }
}

// ── naming ──────────────────────────────────────────────────────────────────

/** Classify an exported function into a naming kind (re-homes the analyzer's
 *  `classifyExportKind`). */
function classifyExportKind(fact: FunctionIndexFact): string {
  if (fact.entityType === 'component' || fact.componentType !== null) {
    return 'react-component';
  }
  if (/^use[A-Z]/.test(fact.name)) return 'hook';
  return 'function';
}

function buildDirKindCases(conventions: readonly MinedConvention[]): Map<string, Map<string, MinedConvention>> {
  const dirKindCases = new Map<string, Map<string, MinedConvention>>();
  for (const conv of conventionsOf(conventions, 'naming')) {
    const dir = conv.directory ?? '.';
    const casing = conv.pattern;
    if (!casing) continue;
    const kind = conv.export_kind ?? 'function';

    if (!dirKindCases.has(dir)) dirKindCases.set(dir, new Map());
    dirKindCases.get(dir)!.set(kind, conv);
  }
  return dirKindCases;
}

function detectNaming(findings: Finding[], facts: readonly FunctionIndexFact[], conventions: readonly MinedConvention[]): void {
  const dirKindCases = buildDirKindCases(conventions);

  for (const fact of facts) {
    if (!fact.isExported) continue;

    const directory = path.dirname(fact.file) || '.';
    const kindConvs = dirKindCases.get(directory);
    if (!kindConvs) continue;

    const rowKind = classifyExportKind(fact);
    const conv = kindConvs.get(rowKind);
    if (!conv) continue;

    if (hasNonLatinChars(fact.name)) continue;

    const casing = detectCase(fact.name);
    if (!casing || casing === conv.pattern) continue;

    const pct = Math.round(conv.confidence * 100);
    findings.push({
      ruleId: 'conventions/naming',
      severity: 'high',
      message:
        `${pct}% of ${rowKind} exports in \`${directory}/\` use ${conv.pattern} — ` +
        `\`${fact.name}\` uses ${casing}${exemplarRef(conv)}`,
      suggestion:
        `Rename \`${fact.name}\` to \`${recase(fact.name, conv.pattern ?? casing)}\` (${conv.pattern}, as the directory names its ${rowKind} exports) and update its callers. ` +
        `If the name has to differ (a framework or a caller outside this project requires it), keep it and ${DISMISS}`,
      file: fact.file,
      line: fact.line,
      column: 1,
      symbol: fact.name,
    });
  }
}

// ── export-shape ────────────────────────────────────────────────────────────

/** Build directory → dominant export form from convention rows (re-homes the
 *  analyzer's `buildDirForms`). */
function buildDirFormsForShape(conventions: readonly MinedConvention[]): Map<string, MinedConvention> {
  const dirForms = new Map<string, MinedConvention>();
  for (const conv of conventionsOf(conventions, 'export-shape')) {
    const dir = conv.directory ?? '.';
    if (!conv.pattern) continue;
    dirForms.set(dir, conv);
  }
  return dirForms;
}

/** Detect an export-shape deviation for each exported function (re-homes the
 *  analyzer's `detectExportShapeForRow`). The form resolves from the
 *  `export-form` fact — the same AST-extracted `(name, isDefault)` pairs the
 *  legacy reducer read as `exportsMap`. */
function detectExportShape(
  findings: Finding[],
  facts: readonly FunctionIndexFact[],
  conventions: readonly MinedConvention[],
  exportForms: readonly ExportFormFact[],
): void {
  const dirForms = buildDirFormsForShape(conventions);

  // file → exports, grouped from the flat export-form fact.
  const exportsByFile = new Map<string, Array<{ name: string; isDefault: boolean }>>();
  for (const e of exportForms) {
    const list = exportsByFile.get(e.file);
    if (list) list.push({ name: e.name, isDefault: e.isDefault });
    else exportsByFile.set(e.file, [{ name: e.name, isDefault: e.isDefault }]);
  }

  for (const fact of facts) {
    if (!fact.isExported) continue;

    const directory = path.dirname(fact.file) || '.';
    const conv = dirForms.get(directory);
    if (!conv) continue;

    const fileExports = exportsByFile.get(fact.file);
    if (!fileExports) continue;
    const match = fileExports.find((e) => e.name === fact.name);
    if (!match) continue;
    const form: 'default' | 'named' = match.isDefault ? 'default' : 'named';
    if (form === conv.pattern) continue;

    const pct = Math.round(conv.confidence * 100);
    findings.push({
      ruleId: 'conventions/export-shape',
      severity: 'high',
      message:
        `${pct}% of exports in \`${directory}/\` use ${conv.pattern} export — ` +
        `\`${fact.name}\` uses ${form}${exemplarRef(conv)}`,
      suggestion:
        (conv.pattern === 'named'
          ? `Export \`${fact.name}\` by name (\`export function ${fact.name}\` or \`export { ${fact.name} }\`) instead of as the default, and change its importers to \`import { ${fact.name} } from …\`. `
          : `Make \`${fact.name}\` the file's default export (\`export default ${fact.name}\`), as the directory does, and change its importers to \`import ${fact.name} from …\`. `) +
        `If a framework requires this form (a route or page file, a config loader), keep it and ${DISMISS}`,
      file: fact.file,
      line: fact.line,
      column: 1,
      symbol: fact.name,
    });
  }
}

// ── import-form ─────────────────────────────────────────────────────────────

/** Build directory → Map<source, convention> from import-form rows (re-homes the
 *  analyzer's `buildDirImports`). The convention's `consequent` is the dominant
 *  form; `antecedent` is the module source. */
function buildDirImportsForForm(conventions: readonly MinedConvention[]): Map<string, Map<string, MinedConvention>> {
  const dirImports = new Map<string, Map<string, MinedConvention>>();
  for (const conv of conventionsOf(conventions, 'import-form')) {
    const dir = conv.directory ?? '.';
    const source = conv.antecedent;
    if (!source) continue;
    const form = conv.consequent;
    if (!form) continue;

    if (!dirImports.has(dir)) dirImports.set(dir, new Map());
    dirImports.get(dir)!.set(source, conv);
  }
  return dirImports;
}

/** Detect an import-form deviation for each import in a function-indexed file
 *  (re-homes the analyzer's `detectImportFormForFile`). The legacy detector read
 *  files from `functions`, so only imports whose file is in the `function-index`
 *  fact are checked — a file with imports but no indexed function is skipped on
 *  both paths. */
function detectImportForm(
  findings: Finding[],
  facts: readonly FunctionIndexFact[],
  importForms: readonly ImportFormFact[],
  conventions: readonly MinedConvention[],
): void {
  const dirImports = buildDirImportsForForm(conventions);
  const funcFiles = new Set(facts.map((f) => f.file));

  for (const imp of importForms) {
    if (!funcFiles.has(imp.file)) continue;
    const directory = path.dirname(imp.file) || '.';
    const conv = dirImports.get(directory)?.get(imp.source);
    if (!conv || imp.form === conv.consequent) continue;

    const pct = Math.round(conv.confidence * 100);
    findings.push({
      ruleId: 'conventions/import-form',
      severity: 'high',
      message:
        `${pct}% of imports of \`${imp.source}\` in \`${directory}/\` ` +
        `use ${conv.consequent} import — this file uses ${imp.form}${exemplarRef(conv)}`,
      suggestion:
        `Change this import to the ${conv.consequent} form the directory uses, ${importFormExample(conv.consequent ?? imp.form, imp.source)}, and update the names it binds. ` +
        `If this file needs the ${imp.form} form (a type-only or side-effect import, a module without that export), keep it and ${DISMISS}`,
      file: imp.file,
      line: imp.line,
      column: 1,
      // §7 — the module source is what located this finding; two deviating
      // imports in one file must not collapse to one fingerprint.
      symbol: imp.source,
    });
  }
}

// ── Rule definitions ────────────────────────────────────────────────────────

/**
 * Does every in-package caller of function `id` make the call `consequent`
 * itself (directly or through a helper)? A call made only inside `antecedent`
 * is not the caller's, as for `id` itself. A function with no caller in its
 * package is judged on its own.
 */
function metByEveryCaller(
  id: number,
  antecedent: string,
  consequent: string,
  facts: readonly FunctionIndexFact[],
  callerCalls: ReadonlyMap<number, ReadonlySet<string>>,
  callsOf: (id: number, antecedent: string) => ReadonlySet<string>,
): boolean {
  const fn = facts[id];
  const dir = path.dirname(fn.file);
  const last = (name: string): string => name.split('.').pop() ?? name;
  const callers: number[] = [];
  for (const [caller, calls] of callerCalls) {
    if (caller === id || path.dirname(facts[caller].file) !== dir) continue;
    if ([...calls].some((c) => last(c) === fn.name)) callers.push(caller);
  }
  return callers.length > 0 && callers.every((caller) => callsOf(caller, antecedent).has(consequent));
}

const usagePair: RuleDefinition<ConventionNeeds> = {
  id: 'conventions/usage-pair',
  analyzer: 'conventions',
  needs: CONVENTION_NEEDS,
  severity: 'high',
  message: META['conventions/usage-pair'].message,
  docs: META['conventions/usage-pair'].docs,
  thresholds: META['conventions/usage-pair'].thresholds,
  samples: META['conventions/usage-pair'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    detectUsagePair(out, ctx.facts['function-index'], ctx.facts['mined-conventions']);
    return out;
  },
};

const errorHandling: RuleDefinition<ConventionNeeds> = {
  id: 'conventions/error-handling',
  analyzer: 'conventions',
  needs: CONVENTION_NEEDS,
  severity: 'high',
  message: META['conventions/error-handling'].message,
  docs: META['conventions/error-handling'].docs,
  thresholds: META['conventions/error-handling'].thresholds,
  samples: META['conventions/error-handling'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    detectErrorHandling(out, ctx.facts['function-index'], ctx.facts['mined-conventions']);
    return out;
  },
};

const naming: RuleDefinition<NamingNeeds> = {
  id: 'conventions/naming',
  analyzer: 'conventions',
  needs: NAMING_NEEDS,
  severity: 'high',
  message: META['conventions/naming'].message,
  docs: META['conventions/naming'].docs,
  thresholds: META['conventions/naming'].thresholds,
  samples: META['conventions/naming'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    detectNaming(out, ctx.facts['function-index'], ctx.facts['mined-conventions']);
    return out;
  },
};

/** The three function-index-servable conventions rules, in registry order. */
export const conventionsRules: readonly (RuleDefinition<ConventionNeeds> | RuleDefinition<NamingNeeds>)[] = [
  usagePair,
  errorHandling,
  naming,
];

/** The export-shape rule reads one extra fact (`export-form`), so it carries a
 *  distinct `Needs` tuple and lives in its own array. */
const EXPORT_SHAPE_NEEDS = declareNeeds({
  typescript: { reads: ['function-index', 'mined-conventions', 'export-form'] },
  go: { inapplicable: 'es-module-syntax' },
  lua: { inapplicable: 'es-module-syntax' },
});
type ExportShapeNeeds = typeof EXPORT_SHAPE_NEEDS;

const exportShape: RuleDefinition<ExportShapeNeeds> = {
  id: 'conventions/export-shape',
  analyzer: 'conventions',
  needs: EXPORT_SHAPE_NEEDS,
  severity: 'high',
  message: META['conventions/export-shape'].message,
  docs: META['conventions/export-shape'].docs,
  thresholds: META['conventions/export-shape'].thresholds,
  samples: META['conventions/export-shape'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    detectExportShape(out, ctx.facts['function-index'], ctx.facts['mined-conventions'], ctx.facts['export-form']);
    return out;
  },
};

/** The export-shape conventions rule, in registry order. */
export const conventionsExportShapeRules: readonly RuleDefinition<ExportShapeNeeds>[] = [
  exportShape,
];

/** The import-form rule reads the `import-form` fact plus the `function-index`
 *  file set (to skip imports in files with no indexed function) and the
 *  `mined-conventions` corpus fact. Its own `Needs` tuple reflects that third
 *  fact, so it lives in its own array alongside export-shape. */
const IMPORT_FORM_NEEDS = declareNeeds({
  typescript: { reads: ['function-index', 'import-form', 'mined-conventions'] },
  go: { inapplicable: 'es-module-syntax' },
  lua: { inapplicable: 'es-module-syntax' },
});
type ImportFormNeeds = typeof IMPORT_FORM_NEEDS;

const importForm: RuleDefinition<ImportFormNeeds> = {
  id: 'conventions/import-form',
  analyzer: 'conventions',
  needs: IMPORT_FORM_NEEDS,
  severity: 'high',
  message: META['conventions/import-form'].message,
  docs: META['conventions/import-form'].docs,
  thresholds: META['conventions/import-form'].thresholds,
  samples: META['conventions/import-form'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    detectImportForm(out, ctx.facts['function-index'], ctx.facts['import-form'], ctx.facts['mined-conventions']);
    return out;
  },
};

/** The import-form conventions rule, in registry order. */
export const conventionsImportFormRules: readonly RuleDefinition<ImportFormNeeds>[] = [
  importForm,
];
