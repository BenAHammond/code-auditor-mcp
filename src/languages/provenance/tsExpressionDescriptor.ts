/**
 * TS within-file-provenance split — the classify arm + the serializable descriptor
 * (Spec 70 Item 4 / Item 3).
 *
 * `computeTsWithinFileProvenance` (receiverResolution.ts) reaches a fixed point
 * over a file's AST: package-import seeds → propagation → wrapper classes →
 * DB-returning functions, ≤10 passes. The phase model's collapse of the
 * double-parse needs that same result *without* a second parse, so the work is
 * split the way Go already splits it (`buildGoBindingEnv` = extract,
 * `classifyGoBindings` = classify):
 *
 *   • extract  — `extractTsWithinFileProvenance` (provenance.ts, where the AST
 *                walkers live) projects everything the fixed point reads into a
 *                serializable {@link TsWithinFileProvenanceExtract}.
 *   • classify — this module re-runs the fixed point over the projection, with no
 *                AST, no adapter, and no source text.
 *
 * The two are pinned byte-identical by `spec70-ts-within-file-parity.spec.ts`:
 * `classifyTsWithinFileProvenance(extractTsWithinFileProvenance(ast, …))` must
 * equal `computeTsWithinFileProvenance(ast, …)` for every fixture.
 *
 * The descriptor is a **closed set** — five structured shapes plus an `unproven`
 * residue — not a general expression serializer. It projects exactly the shapes
 * `tryPropagateFromExpression` / `tryCallProvenance` / `delegatesToProvenanced`
 * dispatch on, and nothing else.
 */

import { classifyRootIdentifier, deriveMemberPath, type Binding, type RootResolutionEnv } from './receiverRoot.js';
import type { ProvenanceEvidence } from './provenance.js';

// ═══════════════════════════════════════════════════════════════════════════
// The descriptor (closed set)
// ═══════════════════════════════════════════════════════════════════════════

export type TsExpressionDescriptor =
  | { readonly kind: 'await'; readonly operand: TsExpressionDescriptor | null }
  | { readonly kind: 'new'; readonly ctorName: string | null }
  | { readonly kind: 'call'; readonly callee: TsExpressionDescriptor | null; readonly args: readonly TsExpressionDescriptor[] }
  | { readonly kind: 'identifier'; readonly name: string }
  | {
      readonly kind: 'member';
      readonly receiver: TsExpressionDescriptor | null;
      readonly property: string | null;
      /**
       * Full source text of this member node (`getNodeText`). `getMemberExpressionReceiver`
       * returns the *full text* of a compound receiver (`env.DB` → "env.DB", `this.db` →
       * "this.db"), and that text cannot be reconstructed from the structural chain once
       * `this`/`super` collapse to `unproven` — so it is folded here, provenance-free,
       * exactly like `isD1Rest` and `new.ctorName`.
       */
      readonly text: string;
    }
  | { readonly kind: 'unproven' }; // residue — literal/object/array/this/super/anything

// ─── Compile-time residue check ──────────────────────────────────────────────
//
// The descriptor is closed. `Exclude<kind, _HandledDescriptorKind>` is `'unproven'`
// only when every *structured* shape has a classify arm; the `const … = true`
// assignment fails the build the moment a structured kind is added to the union
// without one. Same idiom as `handleIdentification.ts` / `phase/seeded-defects.ts`.

type _HandledDescriptorKind = 'await' | 'new' | 'call' | 'identifier' | 'member';
type _UnhandledDescriptorKind = Exclude<TsExpressionDescriptor['kind'], _HandledDescriptorKind>;
const _residueIsOnlyUnproven: _UnhandledDescriptorKind extends 'unproven' ? true : never = true;

// @ts-expect-error — a structured kind lacking a classify arm would widen this to a non-never type
const _missingDescriptorArm: Exclude<_UnhandledDescriptorKind, 'unproven'> = 'unproven';

// ═══════════════════════════════════════════════════════════════════════════
// The extract projection
// ═══════════════════════════════════════════════════════════════════════════

/** A single-file propagation rule, projected in AST pre-order. */
export type PropagationRule =
  | { readonly kind: 'variable-declarator'; readonly names: readonly string[]; readonly value: TsExpressionDescriptor | null }
  | { readonly kind: 'default-parameter'; readonly name: string; readonly value: TsExpressionDescriptor }
  | { readonly kind: 'class-field'; readonly field: string; readonly value: TsExpressionDescriptor }
  | { readonly kind: 'member-assignment'; readonly field: string; readonly value: TsExpressionDescriptor };

/** One call inside a wrapper function's own body (nested functions excluded). */
export interface OwnCall {
  readonly callee: TsExpressionDescriptor | null;
  /** `isD1RestCall` folded at extract — provenance-free, so it is precomputed. */
  readonly isD1Rest: boolean;
  /**
   * `handleSinkParam` — set when the call is a member call that sends one of the
   * function's own parameters as its SQL argument (`db.prepare(sql)`), in a
   * function a bare call can reach: that parameter's position. Whether the
   * receiver is a DB handle is decided at classify ({@link handleSinkPositions}).
   */
  readonly sqlParam?: number;
}

/**
 * Who may prove a handle sink's receiver by its declared type: the project's
 * declared type packages and the file's interface field types — the inputs
 * `classifyRootIdentifier` reads to prove `db: D1Database` (`@cloudflare/
 * workers-types`) or `env.DB` through `Env`. Absent, a sink's receiver is proven
 * by provenance alone.
 */
export interface HandleTypeEnv {
  readonly declaredTypePackages?: ReadonlySet<string>;
  readonly interfaceFields?: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

/**
 * The handle sink of a wrapper's SQL parameters: the positions of the parameters
 * a function sends as the SQL argument of a call on a proven DB handle
 * (`raw(db, sql)` → `db.prepare(sql)`). The receiver is proven the way a
 * wrapper's delegation is ({@link delegatesToProvenanced}), or by its declared
 * type (`db: D1Database` with the type package declared) — the same declaration
 * `identifyHandle` reads when it admits the call. One function serves both
 * provenance mirrors: `learnWrapperNames` projects the AST into the same
 * {@link OwnCall} shape the extract carries.
 *
 * @param ownCalls the function's own calls (nested functions excluded)
 * @param provenanceMap the file's provenance so far
 * @param bindings the file's binding environment
 * @param typeEnv the declared-type inputs, when known
 * @returns the sorted, distinct parameter positions (empty when none)
 */
export function handleSinkPositions(
  ownCalls: readonly OwnCall[],
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
  bindings: ReadonlyMap<string, Binding>,
  typeEnv?: HandleTypeEnv,
): number[] {
  const positions = new Set<number>();
  for (const call of ownCalls) {
    if (call.sqlParam === undefined || positions.has(call.sqlParam)) continue;
    if (delegatesToProvenanced(call.callee, provenanceMap, bindings) || receiverIsTypedHandle(call.callee, bindings, typeEnv)) {
      positions.add(call.sqlParam);
    }
  }
  return [...positions].sort((a, b) => a - b);
}

/** True when a member call's receiver is a DB handle by its declared type alone
 *  (`db: D1Database`, `env.DB` through `Env`) — `classifyRootIdentifier` over the
 *  receiver root's binding, with no provenance. A `this`-rooted receiver is left
 *  to provenance. */
function receiverIsTypedHandle(
  callee: TsExpressionDescriptor | null,
  bindings: ReadonlyMap<string, Binding>,
  typeEnv: HandleTypeEnv | undefined,
): boolean {
  if (!typeEnv?.declaredTypePackages || typeEnv.declaredTypePackages.size === 0) return false;
  if (callee?.kind !== 'member') return false;
  const receiver = resolveReceiverRootText(callee.receiver);
  if (!receiver || /^(this|super)\b/.test(receiver)) return false;
  const root = resolveDescriptorRoot(callee);
  if (root === null) return false;
  const env = {
    provenance: new Map(),
    bindings,
    declaredTypePackages: typeEnv.declaredTypePackages,
    interfaceFields: typeEnv.interfaceFields,
    adapter: undefined,
    sourceCode: '',
  } as unknown as RootResolutionEnv;
  const memberPath = deriveMemberPath(root, receiver, false);
  return classifyRootIdentifier(root, env, 0, memberPath.length > 0 ? { memberPath } : undefined) === 'handle';
}

/** A bare call anywhere in a function's body (closures included) that passes one
 *  of the function's own parameters: the callee's name, and each argument's
 *  position among those parameters (null when it names none). What
 *  `propagateForwardedSqlParams` reads. */
export type ForwardingCall = {
  readonly callee: string;
  readonly paramArgs: readonly (number | null)[];
};

/** One `new`/call expression inside a wrapper class body (nested classes/functions excluded). */
export type ClassCall =
  | { readonly kind: 'new'; readonly ctorName: string | null }
  | { readonly kind: 'call'; readonly callee: TsExpressionDescriptor | null; readonly isD1Rest: boolean };

export interface TsWithinFileProvenanceExtract {
  /** `extractDBProvenancedImports` — the DB-package import seeds. */
  readonly seeds: ReadonlyMap<string, ProvenanceEvidence>;
  /**
   * `buildBindingEnv` — the file's binding environment, projected at extract time
   * so the classify arm can run the package discriminant (`classifyRootIdentifier`)
   * over a receiver root's declaration with no AST. Carried whole rather than
   * reconstructed: `buildBindingEnv` already serializes every binding as a
   * `Binding`/`ValueDescriptor`, so re-deriving it from the propagation rules would
   * be a lossy replica.
   */
  readonly bindings: ReadonlyMap<string, Binding>;
  /** `collectLocalFunctionNames` — S5f refuses to forward through these. */
  readonly localFunctions: ReadonlySet<string>;
  /** The propagation rules, in `walkAST` pre-order. */
  readonly propagationRules: readonly PropagationRule[];
  /** Wrapper-function names + their own-call projections, in `findNodes` pre-order. */
  readonly wrapperFunctions: readonly {
    readonly name: string;
    readonly ownCalls: readonly OwnCall[];
    /** `wrapperSqlParams` — the parameter positions the body sends as SQL. */
    readonly sqlParams?: readonly number[];
    /** `forwardingCalls` — bare calls passing the function's own parameters. */
    readonly forwards?: readonly ForwardingCall[];
  }[];
  /** Wrapper-class names + their class-call projections, in `findNodes` pre-order. */
  readonly wrapperClasses: readonly { readonly name: string; readonly classCalls: readonly ClassCall[] }[];
  /** Function names + their return-expression projections, in `findNodes` pre-order. */
  readonly returningFunctions: readonly { readonly name: string; readonly returnExprs: readonly TsExpressionDescriptor[] }[];
  /**
   * `extractInterfaceFields` — interface / type-alias field types
   * (`Env → { DB: 'D1Database' }`), for the member-chain resolution arm
   * (Spec 70 decision B3). Absent for Go.
   */
  readonly interfaceFields?: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

// ═══════════════════════════════════════════════════════════════════════════
// Classify helpers — descriptor mirrors of the provenance.ts node walkers
// ═══════════════════════════════════════════════════════════════════════════

/** Mirror of `lookupEvidence`: evidence for `name`, or null when empty/unprovenanced. */
function lookupEvidence(
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
  name: string | null,
): ProvenanceEvidence | null {
  if (name && provenanceMap.has(name)) return provenanceMap.get(name)!;
  return null;
}

/**
 * Mirror of `resolveReceiverText` (the `getMemberExpressionReceiver` descent). A
 * bare identifier yields its name; a member yields its full source text (no further
 * descent — `getNodeText` of the object); a call descends into its callee; anything
 * else (`this`/`super`/literal — all `unproven` here) yields null.
 */
function resolveReceiverRootText(desc: TsExpressionDescriptor | null): string | null {
  if (!desc) return null;
  switch (desc.kind) {
    case 'identifier':
      return desc.name;
    case 'member':
      return desc.text;
    case 'call':
      return resolveReceiverRootText(desc.callee);
    default:
      return null;
  }
}

/**
 * Mirror of `resolveReceiverRoot`: resolve a member/call/identifier descriptor to
 * its leftmost root identifier, descending through builder-chain calls and
 * `this`/`super` first-segments. A `this`/`super` object collapses to `unproven`
 * in the descriptor, so it is recovered from the member's folded `text` — the
 * property after `this.`/`super.` is the same first segment `resolveReceiverRoot`
 * returns. A literal receiver resolves to null, matching the source.
 */
function resolveDescriptorRoot(desc: TsExpressionDescriptor | null): string | null {
  if (!desc) return null;
  switch (desc.kind) {
    case 'identifier':
      return desc.name;
    case 'member':
      if (desc.receiver?.kind === 'unproven') {
        const text = desc.text ?? '';
        if ((text.startsWith('this.') || text.startsWith('super.')) && desc.property) {
          return desc.property;
        }
        return null; // a literal receiver — not an identifier root
      }
      return resolveDescriptorRoot(desc.receiver);
    case 'call':
      return resolveDescriptorRoot(desc.callee);
    case 'await':
      return desc.operand ? resolveDescriptorRoot(desc.operand) : null;
    default:
      return null;
  }
}

/**
 * Mirror of `delegatesToProvenanced`: a call delegates when its callee is a
 * provenanced identifier, or a member whose receiver (full text or any dotted
 * segment) is provenanced *and* whose root's declaration is DB-shaped. The root
 * disposition comes from `classifyRootIdentifier` with an empty provenance env, so
 * the receiver's own declaration (a JS global / primitive / literal → not-handle)
 * is consulted rather than its propagated provenance — `join` is
 * `Array.prototype.join` and also `SQL JOIN`, so the method name cannot decide.
 */
function delegatesToProvenanced(
  callee: TsExpressionDescriptor | null,
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
  bindings: ReadonlyMap<string, Binding>,
): boolean {
  if (!callee) return false;

  if (callee.kind === 'identifier') {
    return provenanceMap.has(callee.name);
  }

  if (callee.kind === 'member') {
    const receiver = resolveReceiverRootText(callee.receiver);
    if (!receiver) return false;
    const receiverProvenanced =
      provenanceMap.has(receiver) ||
      // Compound receivers ("env.DB", "db.users") — match any dotted segment.
      receiver.split('.').some((part) => provenanceMap.has(part));
    if (!receiverProvenanced) return false;
    const root = resolveDescriptorRoot(callee);
    if (root === null) return false;
    const env = {
      provenance: new Map(),
      bindings,
      adapter: undefined,
      sourceCode: '',
    } as unknown as RootResolutionEnv;
    return classifyRootIdentifier(root, env) !== 'not-handle';
  }

  return false;
}

/** Mirror of `tryProvenancedArgument` (S5f — higher-order wrapper forwards a handle). */
function classifyProvenancedArgument(
  args: readonly TsExpressionDescriptor[],
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
  localFunctions: ReadonlySet<string> | undefined,
  calleeName: string,
): ProvenanceEvidence | null {
  if (localFunctions && calleeName && localFunctions.has(calleeName)) return null;

  for (const arg of args) {
    const evidence = classifyTsExpression(arg, provenanceMap, localFunctions);
    if (evidence) {
      return {
        identifier: evidence.identifier,
        reason: 'wrapper',
        source: `higher-order wrapper forwards DB handle \`${evidence.identifier}\``,
        chain: evidence.chain,
      };
    }
  }
  return null;
}

/** Mirror of `tryCallProvenance` (rules 2/3 + S5f). */
function classifyCall(
  desc: Extract<TsExpressionDescriptor, { kind: 'call' }>,
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
  localFunctions: ReadonlySet<string> | undefined,
): ProvenanceEvidence | null {
  const callee = desc.callee;
  if (!callee) return null;

  if (callee.kind === 'identifier') {
    const evidence = lookupEvidence(provenanceMap, callee.name);
    // A DB wrapper's result is data, not a handle; the callee is known, so S5f
    // does not apply (mirror of `tryCallProvenance`).
    if (evidence) return evidence.callResultIsData ? null : evidence;
    const argEvidence = classifyProvenancedArgument(desc.args, provenanceMap, localFunctions, callee.name);
    if (argEvidence) return argEvidence;
  }

  if (callee.kind === 'member') {
    const receiver = resolveReceiverRootText(callee.receiver);
    const evidence = lookupEvidence(provenanceMap, receiver);
    if (evidence) return evidence;
  }

  return null;
}

/**
 * Mirror of `tryPropagateFromExpression` over the descriptor. Returns the
 * DB-provenanced evidence the expression names, or null when it names none.
 */
function classifyTsExpression(
  desc: TsExpressionDescriptor,
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
  localFunctions: ReadonlySet<string> | undefined,
): ProvenanceEvidence | null {
  switch (desc.kind) {
    case 'await':
      return desc.operand ? classifyTsExpression(desc.operand, provenanceMap, localFunctions) : null;
    case 'new':
      return lookupEvidence(provenanceMap, desc.ctorName);
    case 'call':
      return classifyCall(desc, provenanceMap, localFunctions);
    case 'identifier':
      return lookupEvidence(provenanceMap, desc.name);
    case 'member':
      return lookupEvidence(provenanceMap, resolveReceiverRootText(desc.receiver));
    case 'unproven':
      return null;
  }
}

/**
 * True when some `return` hands back a DB construction: after unwrapping
 * `await`, a provenanced `new`, a call whose callee is provenanced (and is not
 * itself a data-returning wrapper), or a provenanced identifier. A method result
 * (`db.prepare(sql).all()`, `rows.map(…)`) or a member read is not a
 * construction — it is what the DB work produced. The one predicate both
 * provenance mirrors use to decide a function wrapper's
 * {@link ProvenanceEvidence.callResultIsData}.
 *
 * @param returnExprs the function's return-expression descriptors
 * @param provenanceMap the provenance known when the wrapper is learned
 * @returns true when the function is shown to return a handle
 */
export function returnsDbConstruction(
  returnExprs: readonly TsExpressionDescriptor[],
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
): boolean {
  return returnExprs.some((expr) => {
    let d: TsExpressionDescriptor | null = expr;
    while (d && d.kind === 'await') d = d.operand;
    if (!d || d.kind === 'member') return false;
    if (d.kind === 'call' && d.callee?.kind === 'member') return false;
    return classifyTsExpression(d, provenanceMap, undefined) !== null;
  });
}

/** Mirror of `applyPropagationRule` over one projected rule. */
function classifyPropagationRule(
  rule: PropagationRule,
  provenanceMap: Map<string, ProvenanceEvidence>,
  localFunctions: ReadonlySet<string>,
): boolean {
  switch (rule.kind) {
    case 'variable-declarator': {
      if (!rule.value) return false;
      const propagated = classifyTsExpression(rule.value, provenanceMap, localFunctions);
      if (!propagated) return false;
      let mutated = false;
      for (const varName of rule.names) {
        if (!provenanceMap.has(varName)) {
          provenanceMap.set(varName, {
            identifier: varName,
            reason: 'propagation',
            source: propagated.source,
            chain: [...propagated.chain, propagated.identifier],
            packageName: propagated.packageName,
          });
          mutated = true;
        }
      }
      return mutated;
    }
    case 'default-parameter': {
      const propagated = classifyTsExpression(rule.value, provenanceMap, localFunctions);
      if (propagated && !provenanceMap.has(rule.name)) {
        provenanceMap.set(rule.name, {
          identifier: rule.name,
          reason: 'propagation',
          source: `default parameter = ${propagated.source}`,
          chain: [...propagated.chain, propagated.identifier],
          packageName: propagated.packageName,
        });
        return true;
      }
      return false;
    }
    case 'class-field': {
      const propagated = classifyTsExpression(rule.value, provenanceMap, localFunctions);
      if (propagated && !provenanceMap.has(rule.field)) {
        provenanceMap.set(rule.field, {
          identifier: rule.field,
          reason: 'propagation',
          source: `class field initialized from ${propagated.source}`,
          chain: [...propagated.chain, propagated.identifier],
          packageName: propagated.packageName,
        });
        return true;
      }
      return false;
    }
    case 'member-assignment': {
      const propagated = classifyTsExpression(rule.value, provenanceMap, localFunctions);
      if (propagated && !provenanceMap.has(rule.field)) {
        provenanceMap.set(rule.field, {
          identifier: rule.field,
          reason: 'propagation',
          source: `this.${rule.field} assigned from ${propagated.source}`,
          chain: [...propagated.chain, propagated.identifier],
          packageName: propagated.packageName,
        });
        return true;
      }
      return false;
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// The fixed point (classify)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Mirror of `propagateProvenance` over the projection's rule list.
 * @param extract - The provenance-free within-file projection (rules + seeds).
 * @param provenanceMap - The starting provenance map to propagate into.
 * @returns The map after the propagation rules reach a fixed point.
 */
export function propagateProvenanceFromExtract(
  extract: TsWithinFileProvenanceExtract,
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
): Map<string, ProvenanceEvidence> {
  const map = new Map(provenanceMap);
  const localFunctions = extract.localFunctions;
  let changed = true;
  let iterations = 0;
  const MAX_ITERATIONS = 10;

  while (changed && iterations < MAX_ITERATIONS) {
    changed = false;
    iterations++;
    for (const rule of extract.propagationRules) {
      if (classifyPropagationRule(rule, map, localFunctions)) changed = true;
    }
  }

  return map;
}

/** Mirror of `detectDbWrappers` (functions then classes) over the projection. */
function detectDbWrappersFromExtract(
  extract: TsWithinFileProvenanceExtract,
  provenanceMap: Map<string, ProvenanceEvidence>,
  typeEnv?: HandleTypeEnv,
): Map<string, ProvenanceEvidence> {
  detectDbWrapperFunctionsFromExtract(extract, provenanceMap, typeEnv);

  for (const cls of extract.wrapperClasses) {
    if (provenanceMap.has(cls.name)) continue;
    const isWrapper = cls.classCalls.some((cc) => {
      if (cc.kind === 'new') {
        return cc.ctorName !== null && provenanceMap.has(cc.ctorName);
      }
      return cc.isD1Rest || delegatesToProvenanced(cc.callee, provenanceMap, extract.bindings);
    });
    if (isWrapper) {
      provenanceMap.set(cls.name, {
        identifier: cls.name,
        reason: 'wrapper',
        source: 'class body constructs or calls a DB driver',
        chain: [],
      });
    }
  }

  return provenanceMap;
}

/**
 * The forwarding sink of a wrapper's SQL parameters: a function wrapper that
 * passes its own parameter `i` as argument `j` of a bare call to a wrapper whose
 * SQL parameters include `j` — in its body or in a closure inside it — sends `i`
 * to the database as SQL too (`refused(ctx, sql)` → `boardQuery(ctx.db, sql)`). Grows each wrapper's
 * `sqlParams` to a fixed point — the sets only grow and are bounded by arity, so
 * it terminates. One function serves both provenance mirrors: `detectDbWrappers`
 * projects the AST into the same shape the extract carries.
 *
 * @param fns each function's name and its forwarding calls
 * @param provenanceMap the provenance map whose wrapper evidence is grown in place
 * @returns true when some wrapper's positions grew
 */
export function propagateForwardedSqlParams(
  fns: readonly { readonly name: string; readonly forwards?: readonly ForwardingCall[] }[],
  provenanceMap: Map<string, ProvenanceEvidence>,
): boolean {
  let grew = false;
  for (let changed = true; changed; ) {
    changed = false;
    for (const fn of fns) {
      const evidence = provenanceMap.get(fn.name);
      if (!evidence || evidence.reason !== 'wrapper') continue;
      const positions = new Set(evidence.sqlParams ?? []);
      const before = positions.size;
      for (const call of fn.forwards ?? []) {
        for (const j of provenanceMap.get(call.callee)?.sqlParams ?? []) {
          const i = call.paramArgs[j];
          if (i !== null && i !== undefined) positions.add(i);
        }
      }
      if (positions.size > before) {
        provenanceMap.set(fn.name, { ...evidence, sqlParams: [...positions].sort((a, b) => a - b) });
        changed = true;
        grew = true;
      }
    }
  }
  return grew;
}

/**
 * Mirror of `detectDbWrappers`' *function* arm over the projection — the exact
 * step `buildProvenanceContext` runs (functions only, no classes). The build-side
 * provenance the four receiver consumers read stops at function wrappers; the
 * classify-side fixed point (`classifyTsWithinFileProvenance`) additionally scans
 * classes and returning functions, so the two need distinct mirrors.
 * @param extract - The provenance-free within-file projection (wrapper functions).
 * @param provenanceMap - The provenance map to fold wrapper names into.
 * @param typeEnv - The declared-type inputs for the handle sink, when known.
 * @returns The map with any function wrappers marked provenanced.
 */
export function detectDbWrapperFunctionsFromExtract(
  extract: TsWithinFileProvenanceExtract,
  provenanceMap: Map<string, ProvenanceEvidence>,
  typeEnv?: HandleTypeEnv,
): Map<string, ProvenanceEvidence> {
  const handleTypes = handleTypeEnvOf(extract, typeEnv);
  extract.wrapperFunctions.forEach((fn, i) => {
    const sinks = handleSinkPositions(fn.ownCalls, provenanceMap, extract.bindings, handleTypes);
    if (provenanceMap.has(fn.name)) {
      growWrapperSqlParams(provenanceMap, fn.name, sinks);
      return;
    }
    const isWrapper =
      sinks.length > 0 ||
      fn.ownCalls.some((call) => call.isD1Rest || delegatesToProvenanced(call.callee, provenanceMap, extract.bindings));
    if (isWrapper) {
      const sqlParams = mergePositions(fn.sqlParams, sinks);
      // `returningFunctions` is the same `findNodes` pass, index-aligned.
      const resultIsData = !returnsDbConstruction(extract.returningFunctions[i]?.returnExprs ?? [], provenanceMap);
      provenanceMap.set(fn.name, {
        identifier: fn.name,
        reason: 'wrapper',
        source: 'function body performs a DB operation',
        chain: [],
        ...(resultIsData ? { callResultIsData: true as const } : {}),
        ...(sqlParams.length > 0 ? { sqlParams } : {}),
      });
    }
  });
  propagateForwardedSqlParams(extract.wrapperFunctions, provenanceMap);
  return provenanceMap;
}

/** The handle-type inputs for a file: the caller's declared type packages, and
 *  the file's own interface field types. */
function handleTypeEnvOf(extract: TsWithinFileProvenanceExtract, typeEnv: HandleTypeEnv | undefined): HandleTypeEnv | undefined {
  if (!typeEnv?.declaredTypePackages) return undefined;
  return { declaredTypePackages: typeEnv.declaredTypePackages, interfaceFields: typeEnv.interfaceFields ?? extract.interfaceFields };
}

/** The sorted union of two position lists. */
export function mergePositions(a: readonly number[] | undefined, b: readonly number[]): number[] {
  return [...new Set([...(a ?? []), ...b])].sort((x, y) => x - y);
}

/**
 * Grow an already-learned wrapper's SQL parameter positions by `positions` (a
 * handle sink whose receiver was proven after the wrapper was). Only a wrapper's
 * evidence grows: a same-named handle or import is left alone.
 *
 * @param provenanceMap the provenance map whose wrapper evidence is grown in place
 * @param name the wrapper's name
 * @param positions the positions to add
 * @returns true when the positions grew
 */
export function growWrapperSqlParams(
  provenanceMap: Map<string, ProvenanceEvidence>,
  name: string,
  positions: readonly number[],
): boolean {
  const evidence = provenanceMap.get(name);
  if (!evidence || evidence.reason !== 'wrapper' || positions.length === 0) return false;
  const merged = mergePositions(evidence.sqlParams, positions);
  if (merged.length === (evidence.sqlParams?.length ?? 0)) return false;
  provenanceMap.set(name, { ...evidence, sqlParams: merged });
  return true;
}

/** Mirror of `detectDbReturningFunctions` over the projection. */
function detectDbReturningFunctionsFromExtract(
  extract: TsWithinFileProvenanceExtract,
  provenanceMap: Map<string, ProvenanceEvidence>,
): Map<string, ProvenanceEvidence> {
  for (const fn of extract.returningFunctions) {
    if (provenanceMap.has(fn.name)) continue;
    // `functionReturnsProvenanced` calls `tryPropagateFromExpression` with NO
    // localFunctions argument, so S5f's local-function guard is absent here.
    const returnsProvenanced = fn.returnExprs.some(
      (expr) => classifyTsExpression(expr, provenanceMap, undefined) !== null,
    );
    if (returnsProvenanced) {
      provenanceMap.set(fn.name, {
        identifier: fn.name,
        reason: 'propagation',
        source: 'returns a DB-provenanced construction',
        chain: [],
      });
    }
  }
  return provenanceMap;
}

/**
 * Re-run `computeTsWithinFileProvenance`'s fixed point over a serializable
 * projection, with no AST. `classifyTsWithinFileProvenance(
 * extractTsWithinFileProvenance(ast, …), extraSeeds)` must equal
 * `computeTsWithinFileProvenance(ast, …, extraSeeds)` — pinned by the parity spec.
 * @param extract - The provenance-free within-file projection to classify.
 * @param extraSeeds - Additional cross-file provenanced names to seed the map with.
 * @param typeEnv - The declared-type inputs for the handle sink, when known.
 * @returns The file's provenance map after the fixed point converges.
 */
export function classifyTsWithinFileProvenance(
  extract: TsWithinFileProvenanceExtract,
  extraSeeds: ReadonlyMap<string, ProvenanceEvidence> = new Map(),
  typeEnv?: HandleTypeEnv,
): Map<string, ProvenanceEvidence> {
  const seeds = new Map(extract.seeds);
  for (const [name, evidence] of extraSeeds) {
    if (!seeds.has(name)) seeds.set(name, evidence);
  }

  let prov = new Map(seeds);
  const MAX_PASSES = 10;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const before = prov.size;
    prov = propagateProvenanceFromExtract(extract, prov);
    prov = detectDbWrappersFromExtract(extract, prov, typeEnv);
    prov = detectDbReturningFunctionsFromExtract(extract, prov);
    if (prov.size === before) break;
  }
  return prov;
}
