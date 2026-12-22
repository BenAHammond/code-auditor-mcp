/**
 * Spec 68 §3.2 vertical slice — the SOLID rules, migrated to `analyze(ctx)`.
 *
 * These were the per-file AST checks inside `UniversalSOLIDAnalyzer`; now they
 * read the `file-symbols` fact (a flat array of function / class / interface
 * symbols with metrics pre-computed at process time) and do pure threshold
 * comparison. No AST, no adapter, no source code reaches a rule — the tree died
 * with the file.
 *
 * Eight TypeScript rules migrate here. The Go size rules are re-declared against
 * the Go facts in §9: `struct-size` and `interface-size`'s Go arm read the
 * `type-declarations` fact (§9); `switch-size`, `function-size` and the Go
 * `liskov-substitution` read the §9 Go facts added in their own slices. The
 * thresholds are the Go binary's hardcoded values (struct 15, interface 10),
 * not the TS config keys (`maxInterfaceMembers` is the TS arm only).
 *
 * `message` / `docs` / `thresholds` / `samples` are the same text the rule
 * registry already carries (ruleRegistry.ts) — pulled by reference so the two
 * cannot drift before §15 folds the registry into these definitions. `severity`
 * and `analyze` are new here; the registry never carried `severity`.
 */

import { declareNeeds } from '../languageCoverage.js';
import { idiomFor, optionalIdiomFor } from '../idioms.js';
import type { RuleDefinition, Finding, FindingRemedy, ThresholdValues, AnalysisContext, ResolutionClass } from '../types.js';
import { remedyOf } from '../types.js';
import type { FileSymbols, FileFunctionSymbol, FileClassSymbol, FileInterfaceSymbol, FileMethodSymbol, FunctionBlock } from '../../facts/symbols.js';
import type { FunctionSignalFact, SwitchFact } from '../../facts/shapes.js';
import type { Severity, Resolution } from '../../types.js';
import { collectFunctionLikes, oversizedFunctionLikes, methodsDeclaredApart, isErrorSubclass, type FunctionLike, type SizedMethod } from '../../core/functionMetrics.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { fieldGroups, methodGroups } from '../../core/fieldGroups.js';

/** The shared declaration for every TS SOLID rule in this slice. */
function qualifiedMethod(clsName: string, methodName: string): string {
  return `${clsName}.${methodName}`;
}

// ── What each rule reads, per language ──────────────────────────────────────
// Every rule takes a position on every language (languageCoverage.ts); the
// `formats`/`facts` the runner sees are derived from these, never hand-listed.

/** Function metrics read the same `file-symbols` fact in every language. */
const FUNCTION_METRIC_NEEDS = declareNeeds({
  typescript: { reads: ['file-symbols'] },
  go: { reads: ['file-symbols'] },
  lua: { reads: ['file-symbols'] },
});
type FunctionMetricNeeds = typeof FUNCTION_METRIC_NEEDS;

/** Symbol rules with no Lua reading yet (Lua has no class or concern facts). */
const SYMBOL_NEEDS = declareNeeds({
  typescript: { reads: ['file-symbols'] },
  go: { reads: ['file-symbols'] },
  lua: { unsupported: true },
});
type SymbolNeeds = typeof SYMBOL_NEEDS;

/** `open-closed` resolves an `instanceof` target's `extends` chain. */
const OPEN_CLOSED_NEEDS = declareNeeds({
  typescript: { reads: ['file-symbols', 'resolution'] },
  go: { inapplicable: 'class-inheritance' },
  lua: { unsupported: true },
});

/** Go's struct field count. TypeScript's equivalent (a type with too many
 *  members) is `interface-size`. */
const STRUCT_SIZE_NEEDS = declareNeeds({
  typescript: { coveredBy: 'interface-size', because: 'a TypeScript type with too many members is an oversized interface or object type' },
  go: { reads: ['type-declarations'] },
  lua: { unsupported: true },
});

/** Go's combined size signal (complexity AND returns AND params). */
const FUNCTION_SIZE_NEEDS = declareNeeds({
  typescript: { coveredBy: 'solid/method-complexity', because: 'TypeScript reports the complexity and parameter signals separately (method-complexity, parameter-count)' },
  go: { reads: ['function-signals'] },
  lua: { unsupported: true },
});

const SWITCH_SIZE_NEEDS = declareNeeds({
  typescript: { coveredBy: 'solid/method-complexity', because: 'every TypeScript switch case adds to the enclosing function\'s cyclomatic complexity' },
  go: { reads: ['switches'] },
  lua: { inapplicable: 'no-switch-statement' },
});

/** Substitutability: TypeScript checks an override that throws where its
 *  parent does not; Go has no overriding, so it checks a method that panics
 *  instead of returning an error. Same concept, two rule IDs. */
const ABORTING_METHOD_NEEDS = declareNeeds({
  typescript: { coveredBy: 'solid/liskov-substitution', because: 'TypeScript substitutability is an override that throws where its parent does not' },
  go: { reads: ['function-signals'] },
  lua: { unsupported: true },
});
const THROWING_OVERRIDE_NEEDS = declareNeeds({
  typescript: { reads: ['file-symbols'] },
  go: { coveredBy: 'liskov-substitution', because: 'Go has no overriding; its substitutability defect is a method that panics instead of returning an error' },
  lua: { unsupported: true },
});

/** Read a numeric threshold with a documented fallback (the same value as
 *  `DEFAULT_SOLID_CONFIG`; config resolution proper lands in §10). */
function num(t: ThresholdValues, key: string, fallback: number): number {
  const v = t[key];
  return typeof v === 'number' ? v : fallback;
}

/** The baseline symbol identity the old analyzer used for a function/method. */
function symbolOf(name: string, line: number, column?: number): string {
  if (name && name !== '<anonymous>') return name;
  return `anonymous@${line}:${column ?? 0}`;
}

/** A finding with the fields every SOLID rule shares. */
/** How a finding says to record a deliberate exception. */
const DISMISS_COMMAND = '`code-audit dismiss <fingerprint> --reason "…"`';

/** What to do with a function whose cyclomatic complexity is over the limit. */
function complexityFix(name: string, file: string, line: number): Resolution {
  return {
    action: 'break-down-function',
    summary: `Move each independent block of "${name}" (a setup stage, a switch arm, a loop body) into its own function named for what it does, ` +
      'and turn nested conditions into early returns; each block takes its branches with it. ' +
      `If it is one flat dispatch that reads best whole (a command switch, a table of cases), keep it and dismiss this finding with that reason (${DISMISS_COMMAND}).`,
    symbols: [name], files: [file], lines: [line],
  };
}

/** What to do with an oversized struct: the field groups that could become their own structs, when its names show them. */
function structSplitFix(name: string, fields: readonly string[], file: string, line: number): Resolution {
  const groups = fieldGroups(fields).slice(0, 3);
  const listed = groups.map((g) => `${g.pattern} (${g.fields.slice(0, 6).join(', ')}${g.fields.length > 6 ? `, and ${g.fields.length - 6} more` : ''})`);
  const summary = groups.length > 0
    ? `Move the fields that belong together into their own structs held by "${name}": ${listed.join('; ')}.`
    : `Group the fields of "${name}" that are set and read together into their own structs, held as fields of "${name}".`;
  return {
    action: 'split-struct',
    summary: `${summary} If its fields are one unit, dismiss this finding with that reason (${DISMISS_COMMAND}).`,
    symbols: [name, ...groups.flatMap((g) => g.fields)], files: [file], lines: [line],
  };
}

function finding(opts: {
  ruleId: string;
  severity: Severity;
  message: string;
  file: string;
  line: number;
  column: number | undefined;
  symbol: string | undefined;
} & FindingRemedy): Finding {
  const { ruleId, severity, message, file, line, column, symbol } = opts;
  return { ruleId, severity, message, file, line, column, symbol, ...remedyOf({ rule: ruleId, suggestion: opts.suggestion, resolution: opts.resolution }) };
}

/** Build the two size rules (`function-length`, `parameter-count`), which differ
 *  only in the metric, threshold key, message, and resolution. The shared
 *  `RuleDefinition` scaffolding and the `analyze` body (collect oversized
 *  function-likes → `finding`) are identical, so they live here once; each rule
 *  is a `makeSizeRule({ ... })` call carrying only the varying prose. */
function makeSizeRule(spec: {
  id: string;
  severity: Severity;
  thresholdKey: string;
  fallback: number;
  measure: (fn: FunctionLike) => number;
  messageFor: (fn: FunctionLike, max: number) => string;
  resolutionFor: (fn: FunctionLike) => Resolution;
  /** Symbol-level exemptions, keyed by the function/method name, with the reason
   *  each is exempt (recorded so an exemption is a reviewed decision, not a
   *  silent skip). A name is unambiguous enough here: the size rules iterate the
   *  whole corpus, so a collision would be caught in review. */
  exemptions?: Readonly<Record<string, string>>;
}): RuleDefinition<FunctionMetricNeeds> {
  const exemptions = spec.exemptions ?? {};
  return {
    id: spec.id,
    analyzer: 'solid',
    needs: FUNCTION_METRIC_NEEDS,
    severity: spec.severity,
    message: META[spec.id].message,
    docs: META[spec.id].docs,
    thresholds: META[spec.id].thresholds,
    thresholdRationale: META[spec.id].thresholdRationale,
    samples: META[spec.id].samples,
    analyze(ctx): Finding[] {
      const max = num(ctx.thresholds, spec.thresholdKey, spec.fallback);
      return oversizedFunctionLikes(ctx.facts['file-symbols'], max, spec.measure)
        .filter((fn) => !(fn.name in exemptions))
        .map((fn) => finding({
          ruleId: spec.id, severity: spec.severity, message: spec.messageFor(fn, max),
          file: fn.file, line: fn.line, column: fn.column, symbol: symbolOf(fn.name, fn.line, fn.column),
          resolution: spec.resolutionFor(fn),
        }));
    },
  };
}

const META = RULE_REGISTRY;

// ── solid/class-size ────────────────────────────────────────────────────────

const classSize: RuleDefinition<SymbolNeeds> = {
  id: 'solid/class-size',
  analyzer: 'solid',
  needs: SYMBOL_NEEDS,
  severity: 'high',
  message: META['solid/class-size'].message,
  docs: META['solid/class-size'].docs,
  thresholds: META['solid/class-size'].thresholds,
  thresholdRationale: META['solid/class-size'].thresholdRationale,
  samples: META['solid/class-size'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    const methodsThreshold = num(ctx.thresholds, 'classMethodsThreshold', num(ctx.thresholds, 'maxMethodsPerClass', 20));
    const maxAggregate = num(ctx.thresholds, 'classAggregateComplexity', 150);
    const maxMethodComplexity = num(ctx.thresholds, 'maxMethodComplexity', 50);
    const siblings = methodsDeclaredApart(ctx.facts['file-symbols']);

    for (const s of ctx.facts['file-symbols']) {
      if (s.kind !== 'class') continue;
      const cls = s as FileClassSymbol;
      const line = cls.line;
      const column = cls.column;
      const methods: SizedMethod[] = [
        ...cls.methods.map((m) => ({ name: m.name, line: m.line, complexity: m.complexity, file: cls.file })),
        ...(cls.methodScope !== undefined ? siblings.get(`${cls.methodScope}\0${cls.name}`) ?? [] : []),
      ];
      const methodCount = methods.length;
      const aggregateComplexity = methods.reduce((sum, m) => sum + m.complexity, 0);
      const files = [...new Set(methods.map((m) => m.file).concat(cls.file))];
      const acrossFiles = files.length > 1 ? ` across ${files.length} files` : '';
      const split = {
        symbols: methods.map((m) => qualifiedMethod(cls.name, m.name)),
        files,
        lines: methods.map((m) => m.line),
      };

      const { one: owner, many: owners } = idiomFor(cls.file, 'methodOwner');
      const Owner = owner[0].toUpperCase() + owner.slice(1);
      const overCount = methodCount > methodsThreshold;
      if (overCount) {
        const groups = methodGroups(methods.map((m) => m.name)).slice(0, 4);
        const extract = groups.length > 0
          ? `Move each group of methods that share a subject into its own ${owner}: ${groups.map((g) => `${g.pattern} (${g.fields.length} methods)`).join(', ')}.`
          : `Split ${owner} "${cls.name}" (${methodCount} methods) into smaller ${owners} by extracting a cohesive subset of its methods.`;
        out.push(finding({
          ruleId: 'solid/class-size', severity: 'high',
          message: `${Owner} "${cls.name}" has ${methodCount} methods${acrossFiles}, exceeding the maximum of ${methodsThreshold}. Consider splitting it into smaller ${owners}.`,
          file: cls.file, line, column, symbol: cls.name,
          resolution: {
            action: 'split-class',
            summary: `${extract} If its size is its job (a generated client, a catalog of endpoints), keep it and dismiss this finding with that reason (${DISMISS_COMMAND}).`,
            ...split,
          },
        }));
      }

      // Methods complex enough to be worth moving: over half the per-method limit.
      const complex = methods.filter((m) => m.complexity * 2 > maxMethodComplexity).sort((a, b) => b.complexity - a.complexity);
      // Reported for its method count already, with no complex method, the
      // aggregate only restates the count: one finding per cause.
      if (aggregateComplexity > maxAggregate && !(overCount && complex.length === 0)) {
        const named = complex.slice(0, 5).map((m) => `${m.name} (${m.complexity})`).join(', ');
        const move = complex.length > 0
          ? `move its most-complex methods, ${named}${complex.length > 5 ? `, and ${complex.length - 5} more` : ''}, into a separate ${owner} or break each down.`
          : `move its most-complex methods into a separate ${owner}.`;
        out.push(finding({
          ruleId: 'solid/class-size', severity: 'high',
          message: `${Owner} "${cls.name}" has aggregate cyclomatic complexity ${aggregateComplexity}${acrossFiles}, exceeding the maximum of ${maxAggregate}. Consider splitting the ${owner}.`,
          file: cls.file, line, column, symbol: cls.name,
          resolution: {
            action: 'split-class',
            summary: `Split ${owner} "${cls.name}" (aggregate complexity ${aggregateComplexity}): ${move} If its methods are each simple and only many, keep it and dismiss this finding with that reason (${DISMISS_COMMAND}).`,
            ...split,
          },
        }));
      }
    }
    return out;
  },
};

// ── solid/method-complexity ─────────────────────────────────────────────────

const methodComplexity: RuleDefinition<FunctionMetricNeeds> = {
  id: 'solid/method-complexity',
  analyzer: 'solid',
  needs: FUNCTION_METRIC_NEEDS,
  severity: 'high',
  message: META['solid/method-complexity'].message,
  docs: META['solid/method-complexity'].docs,
  thresholds: META['solid/method-complexity'].thresholds,
  thresholdRationale: META['solid/method-complexity'].thresholdRationale,
  samples: META['solid/method-complexity'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    const max = num(ctx.thresholds, 'maxMethodComplexity', 50);

    for (const s of ctx.facts['file-symbols']) {
      if (s.kind === 'function') {
        const f = s as FileFunctionSymbol;
        if (f.complexity > max) {
          out.push(finding({
            ruleId: 'solid/method-complexity', severity: 'high',
            message: `Function "${f.name}" has cyclomatic complexity ${f.complexity}, exceeding the maximum of ${max}.`,
            file: f.file, line: f.line, column: f.column, symbol: symbolOf(f.name, f.line, f.column),
            resolution: complexityFix(f.name, f.file, f.line),
          }));
        }
      } else if (s.kind === 'class') {
        const cls = s as FileClassSymbol;
        for (const m of cls.methods) {
          if (m.complexity > max) {
            out.push(finding({
              ruleId: 'solid/method-complexity', severity: 'high',
              message: `Method "${cls.name}.${m.name}" has cyclomatic complexity ${m.complexity}, exceeding the maximum of ${max}.`,
              file: cls.file, line: m.line, column: m.column, symbol: qualifiedMethod(cls.name, m.name),
              resolution: complexityFix(`${cls.name}.${m.name}`, cls.file, m.line),
            }));
          }
        }
      }
    }
    return out;
  },
};

// ── solid/open-closed ───────────────────────────────────────────────────────

const openClosed: RuleDefinition<typeof OPEN_CLOSED_NEEDS> = {
  id: 'solid/open-closed',
  analyzer: 'solid',
  needs: OPEN_CLOSED_NEEDS,
  severity: 'high',
  message: META['solid/open-closed'].message,
  docs: META['solid/open-closed'].docs,
  thresholds: META['solid/open-closed'].thresholds,
  samples: META['solid/open-closed'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    const symbols = ctx.facts['file-symbols'];
    const classes = symbols.filter((s): s is FileClassSymbol => s.kind === 'class');
    const resolutionClasses = ctx.facts['resolution'].classes;

    for (const cls of classes) {
      if (cls.instanceofTargets.length === 0) continue;
      // An `instanceof` against an Error subclass is a catch-dispatch guard
      // (resolve the target up its extends chain), not an OCP violation. Only a
      // remaining domain type fires.
      const builtinErrors = new Set(idiomFor(cls.file, 'builtinErrorTypes'));
      const domainTargets = cls.instanceofTargets.filter((t) => !isErrorSubclass(t, resolutionClasses, builtinErrors));
      if (domainTargets.length === 0) continue;
      const targets = domainTargets.map((t) => `"${t}"`).join(', ');
      out.push(finding({
        ruleId: 'solid/open-closed', severity: 'high',
        message: `Class "${cls.name}" uses instanceof against a user-defined type. Consider composition or inheritance for extension.`,
        suggestion:
          `Replace the instanceof checks against ${targets} with a method those types implement (each type carries its own behaviour), or a discriminant field the class switches on, so a new type needs no change to "${cls.name}". ` +
          `If the checked types are a closed set this code owns, keep it and dismiss this finding with that reason (${DISMISS_COMMAND}).`,
        file: cls.file, line: cls.line, column: cls.column, symbol: cls.name,
      }));
    }
    return out;
  },
};

// ── solid/single-responsibility ─────────────────────────────────────────────

const singleResponsibility: RuleDefinition<SymbolNeeds> = {
  id: 'solid/single-responsibility',
  analyzer: 'solid',
  needs: SYMBOL_NEEDS,
  severity: 'high',
  message: META['solid/single-responsibility'].message,
  docs: META['solid/single-responsibility'].docs,
  thresholds: META['solid/single-responsibility'].thresholds,
  samples: META['solid/single-responsibility'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    for (const fn of collectFunctionLikes(ctx.facts['file-symbols'])) {
      const groups = fn.concernGroups;
      if (groups.length < 2) continue;
      const labels = groups.join(', ');
      out.push(finding({
        ruleId: 'solid/single-responsibility', severity: 'high',
        message: `Function "${fn.name}" mixes ${groups.length} unrelated concerns (${labels}). Split it into one function per concern.`,
        file: fn.file, line: fn.line, column: fn.column, symbol: symbolOf(fn.name, fn.line, fn.column),
        resolution: {
          action: 'split-function',
          summary: `Split "${fn.name}" into one function per concern (${labels}) and compose them at the call site. If these steps are one operation that must stay together, keep it and dismiss this finding with that reason (${DISMISS_COMMAND}).`,
          symbols: [fn.name],
          files: [fn.file],
          lines: [fn.line],
        },
      }));
    }
    return out;
  },
};

// ── function-length ─────────────────────────────────────────────────────────

/** ` Its largest blocks are lines 40–120 (a \`switch\`) and …`, or nothing when none dominates. */
function blockList(blocks: readonly FunctionBlock[]): string {
  if (blocks.length === 0) return '';
  const parts = blocks.map((b) => `${b.line}–${b.endLine} (${b.label})`);
  const listed = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return ` Its largest ${blocks.length === 1 ? 'block is lines' : 'blocks are lines'} ${listed}.`;
}

/** Where to split an over-long function: its named blocks, or the steps its statements fall into. */
function lengthFix(fn: FunctionLike): Resolution {
  const blocks = fn.largestBlocks ?? [];
  const jsx = blocks.some((b) => b.label === 'the returned JSX');
  const summary = blocks.length > 0
    ? `Move each of those blocks into its own function named for what it does, passing in what it reads and returning what it sets` +
      (jsx ? '; split the returned JSX into child components, one per section.' : '.')
    : `No single block dominates "${fn.name}": group the consecutive statements that serve one step (they usually sit under one comment or between blank lines) into a function named for that step.`;
  return {
    action: 'break-down-function',
    summary: `${summary} If the length is one flat list that reads best whole (a route table, a registry), dismiss this finding with that reason (${DISMISS_COMMAND}).`,
    symbols: [fn.name],
    files: [fn.file],
    lines: [fn.line, ...blocks.map((b) => b.line)],
  };
}

const functionLength = makeSizeRule({
  id: 'function-length',
  severity: 'high',
  thresholdKey: 'maxLinesPerMethod',
  fallback: 200,
  measure: (fn) => fn.lineCount,
  messageFor: (fn, max) => `Function "${fn.name}" has ${fn.lineCount} lines, exceeding the maximum of ${max}.${blockList(fn.largestBlocks ?? [])}`,
  resolutionFor: (fn) => lengthFix(fn),
});

// ── parameter-count ─────────────────────────────────────────────────────────

/** The file's language's way to cut down a function's parameters. */
function bundleRemedy(fn: FunctionLike): string {
  return idiomFor(fn.file, 'bundleParameters')({ name: fn.name, count: fn.parameterCount, ambient: fn.ambientParameterNames ?? [] });
}

const parameterCount = makeSizeRule({
  id: 'parameter-count',
  severity: 'high',
  thresholdKey: 'maxParametersPerMethod',
  fallback: 6,
  measure: (fn) => fn.parameterCount,
  messageFor: (fn, max) => {
    const ambient = fn.ambientParameterNames ?? [];
    const besides = ambient.length > 0 ? ` besides ${ambient.join(', ')}` : '';
    return `Function "${fn.name}" has ${fn.parameterCount} parameters${besides}, exceeding the maximum of ${max}. ${bundleRemedy(fn)}`;
  },
  resolutionFor: (fn) => ({
    action: 'bundle-params',
    summary: `${bundleRemedy(fn)} If each parameter is independent and every caller passes its own values, keep it and dismiss this finding with that reason (${DISMISS_COMMAND}).`,
    symbols: fn.parameterNames,
    files: [fn.file],
    lines: [fn.line],
  }),
});

// ── interface-size ──────────────────────────────────────────────────────────

const interfaceSize: RuleDefinition<SymbolNeeds> = {
  id: 'interface-size',
  analyzer: 'solid',
  needs: SYMBOL_NEEDS,
  severity: 'high',
  message: META['interface-size'].message,
  docs: META['interface-size'].docs,
  thresholds: META['interface-size'].thresholds,
  thresholdRationale: META['interface-size'].thresholdRationale,
  samples: META['interface-size'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    // One configured threshold for every language: an interface's member
    // count over `file-symbols` (TypeScript and Go both produce it).
    const max = num(ctx.thresholds, 'maxInterfaceMembers', 25);
    for (const s of ctx.facts['file-symbols']) {
      if (s.kind !== 'interface') continue;
      const iface = s as FileInterfaceSymbol;
      if (!iface.hasMethodMembers || iface.memberCount <= max) continue;
      out.push(finding({
        ruleId: 'interface-size', severity: 'high',
        message: `Interface "${iface.name}" has ${iface.memberCount} members, exceeding the maximum of ${max}.`,
        file: iface.file, line: iface.line, column: iface.column, symbol: iface.name,
        resolution: {
          action: 'split-interface',
          summary: `Split "${iface.name}" by its callers: list which members each caller uses and give each such set its own small interface, ` +
            'declared beside the code that depends on it; the implementation keeps every method and satisfies them all. ' +
            `If every caller uses most of the members, dismiss this finding with that reason (${DISMISS_COMMAND}).`,
          symbols: [iface.name], files: [iface.file], lines: [iface.line],
        },
      }));
    }
    return out;
  },
};

// ── struct-size ─────────────────────────────────────────────────────────────

const structSize: RuleDefinition<typeof STRUCT_SIZE_NEEDS> = {
  id: 'struct-size',
  analyzer: 'solid',
  needs: STRUCT_SIZE_NEEDS,
  severity: 'high',
  message: META['struct-size'].message,
  docs: META['struct-size'].docs,
  thresholds: META['struct-size'].thresholds,
  thresholdRationale: META['struct-size'].thresholdRationale,
  samples: META['struct-size'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    // A struct with no methods is a record — a row, a payload, a config — whose
    // size is its data contract's, as interface-size exempts a TypeScript
    // interface with no method members. A large struct is a god object only
    // when it also carries behavior. Its methods may sit in any file of its
    // package, so they are keyed by the reader's scope and receiver name.
    const withMethods = new Set<string>();
    for (const decl of ctx.facts['type-declarations']) {
      if (decl.kind === 'method') withMethods.add(`${decl.scope}\0${decl.receiver}`);
    }
    for (const decl of ctx.facts['type-declarations']) {
      if (decl.kind !== 'struct') continue;
      // The Go binary's hardcoded threshold (15 fields), over the struct's own
      // state: a tagged field is a serialized contract's (a JSON body, a row, a
      // config file), sized by that schema, not by the type's design. Column 0
      // matches the Go binary, which never sets it.
      const stateFields = decl.fieldCount - decl.taggedFieldCount;
      if (stateFields <= 15) continue;
      if (!withMethods.has(`${decl.scope}\0${decl.name}`)) continue;
      out.push(finding({
        ruleId: 'struct-size', severity: 'high',
        message: `Struct "${decl.name}" has ${stateFields} untagged fields, exceeding the maximum of 15.`,
        file: decl.file, line: decl.line, column: 0, symbol: decl.name,
        resolution: structSplitFix(decl.name, decl.untaggedFieldNames ?? [], decl.file, decl.line),
      }));
    }
    return out;
  },
};

// ── function-size (Go) ──────────────────────────────────────────────────────

const functionSize: RuleDefinition<typeof FUNCTION_SIZE_NEEDS> = {
  id: 'function-size',
  analyzer: 'solid',
  needs: FUNCTION_SIZE_NEEDS,
  severity: 'high',
  message: META['function-size'].message,
  docs: META['function-size'].docs,
  thresholds: META['function-size'].thresholds,
  thresholdRationale: META['function-size'].thresholdRationale,
  samples: META['function-size'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    for (const fn of ctx.facts['function-signals']) {
      // The Go binary's AND-combined size signal (solid.go `analyzeFunctionSize`):
      // complexity > 20 && returns > 2 && params > 6. Column 0 matches the Go
      // binary, which never sets it.
      if (!(fn.complexity > 20 && fn.returnCount > 2 && fn.parameterCount > 6)) continue;
      out.push(finding({
        ruleId: 'function-size', severity: 'high',
        message: `Function "${fn.name}" has ${fn.parameterCount} parameters, ${fn.returnCount} return values and cyclomatic complexity ${fn.complexity}; ` +
          'each is over its limit (6, 2 and 20).',
        file: fn.file, line: fn.line, column: 0, symbol: fn.name,
        resolution: {
          action: 'break-down-function',
          summary: `Pass "${fn.name}"'s related parameters as one struct, return a result struct instead of ${fn.returnCount} values, ` +
            'and move each independent block into its own function named for what it does. ' +
            `If the shape is fixed by an interface it implements, keep it and dismiss this finding with that reason (${DISMISS_COMMAND}).`,
          symbols: [fn.name], files: [fn.file], lines: [fn.line],
        },
      }));
    }
    return out;
  },
};

// ── switch-size (Go) ────────────────────────────────────────────────────────

/** Most case clauses (`default` included) a switch may have before it is reported. */
const SWITCH_CASE_LIMIT = 8;

/** How to clear a switch that is right as it stands. */
const SWITCH_DISMISS = 'dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).';

const switchSize: RuleDefinition<typeof SWITCH_SIZE_NEEDS> = {
  id: 'switch-size',
  analyzer: 'solid',
  needs: SWITCH_SIZE_NEEDS,
  severity: 'high',
  message: META['switch-size'].message,
  docs: META['switch-size'].docs,
  thresholds: META['switch-size'].thresholds,
  thresholdRationale: META['switch-size'].thresholdRationale,
  samples: META['switch-size'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    for (const sw of ctx.facts['switches']) {
      // The Go binary's hardcoded threshold (8 cases, `default` included).
      if (sw.caseCount <= SWITCH_CASE_LIMIT) continue;
      const typeSwitch = sw.kind === 'type-switch';
      out.push({
        ...finding({
          ruleId: 'switch-size', severity: 'high',
          message: `${typeSwitch ? 'Type switch' : 'Switch statement'} has ${sw.caseCount} case clauses (\`default\` included), more than the limit of ${SWITCH_CASE_LIMIT}.`,
          file: sw.file, line: sw.line, column: 0, symbol: undefined,
          suggestion: typeSwitch
          ? 'Move the per-type behaviour behind an interface method each type implements, or merge cases that do the same thing (`case A, B:`). '
            + `If every case is distinct over a closed set of types (built-in types, a fixed set of message or option types), keep it and ${SWITCH_DISMISS}`
          : 'If each case maps a value to a result, replace the cases with a lookup table (a map from case value to result, with the default as the missing-key branch). Otherwise merge cases that do the same thing (`case a, b:`) or move each case body into its own function. '
            + `If the cases are distinct steps that read best side by side, keep it and ${SWITCH_DISMISS}`,
        }),
      });
    }
    return out;
  },
};

// ── liskov-substitution (a method that aborts) ────────────────────────────────────────────────

const abortingMethodSubstitution: RuleDefinition<typeof ABORTING_METHOD_NEEDS> = {
  id: 'liskov-substitution',
  analyzer: 'solid',
  needs: ABORTING_METHOD_NEEDS,
  severity: 'severe',
  message: META['liskov-substitution'].message,
  docs: META['liskov-substitution'].docs,
  thresholds: META['liskov-substitution'].thresholds,
  thresholdRationale: META['liskov-substitution'].thresholdRationale,
  samples: META['liskov-substitution'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    for (const fn of ctx.facts['function-signals']) {
      // LSP governs methods only — a free function has no supertype to violate.
      if (!fn.isMethod || !fn.aborts) continue;
      out.push(finding({
        ruleId: 'liskov-substitution', severity: 'severe',
        message: `Method "${fn.name}" calls ${idiomFor(fn.file, 'abort')}. Consider returning an error instead so the method stays substitutable.`,
        suggestion:
          `Return an error from "${fn.name}" instead of calling ${idiomFor(fn.file, 'abort')}, and let its caller decide whether to stop. ` +
          `If the failure is a broken invariant that must stop the process (bad startup configuration), keep it and dismiss this finding with that reason (${DISMISS_COMMAND}).`,
        file: fn.file, line: fn.line, column: 0, symbol: fn.name,
      }));
    }
    return out;
  },
};

// ── solid/liskov-substitution (an override that throws) ───────────────────────────────────────────────

const throwingOverrideSubstitution: RuleDefinition<typeof THROWING_OVERRIDE_NEEDS> = {
  id: 'solid/liskov-substitution',
  analyzer: 'solid',
  needs: THROWING_OVERRIDE_NEEDS,
  severity: 'severe',
  message: META['solid/liskov-substitution'].message,
  docs: META['solid/liskov-substitution'].docs,
  thresholds: META['solid/liskov-substitution'].thresholds,
  samples: META['solid/liskov-substitution'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    const symbols = ctx.facts['file-symbols'];
    const classes = symbols.filter((s): s is FileClassSymbol => s.kind === 'class');

    for (const cls of classes) {
      if (!cls.extends) continue;
      // Parent resolution is within-file, matching the old analyzer
      // (`adapter.extractClasses(ast)` over one file's AST).
      const parent = classes.find((c) => c.file === cls.file && c.name === cls.extends);
      if (!parent) continue;
      const parentMethods = new Map(parent.methods.map((m) => [m.name, m]));

      const constructorName = optionalIdiomFor(cls.file, 'constructorName');
      for (const m of cls.methods) {
        if (m.name === constructorName) continue;
        const parentMethod = parentMethods.get(m.name);
        if (!parentMethod) continue;
        if (m.throws && !parentMethod.throws) {
          out.push(finding({
            ruleId: 'solid/liskov-substitution', severity: 'severe',
            message: `Method "${cls.name}.${m.name}" overrides "${parent.name}.${m.name}" and throws where the parent does not. Callers of the parent contract cannot handle it.`,
            suggestion:
              `Make "${cls.name}.${m.name}" keep the parent's contract: return what "${parent.name}.${m.name}" returns for this case (an empty result, null, an error value) instead of throwing. ` +
              `If "${cls.name}" cannot support "${m.name}" at all, it should hold a "${parent.name}" rather than extend it. ` +
              `If the parent's callers are documented to expect this throw, keep it and dismiss this finding with that reason (${DISMISS_COMMAND}).`,
            file: cls.file, line: m.line, column: m.column, symbol: qualifiedMethod(cls.name, m.name),
          }));
        }
      }
    }
    return out;
  },
};

/** The eight TypeScript SOLID rules plus the §9 Go re-declarations, in registry
 *  order. The element type is the *union* of each rule's `RuleDefinition<N>`
 *  (not `any`) so the consumed-set check can recover the Go facts each declares;
 *  a slice runner that feeds one broad context casts at the call site. */
export const solidRules = [
  classSize,
  methodComplexity,
  openClosed,
  singleResponsibility,
  functionLength,
  parameterCount,
  interfaceSize,
  throwingOverrideSubstitution,
  structSize,
  functionSize,
  switchSize,
  abortingMethodSubstitution,
];
