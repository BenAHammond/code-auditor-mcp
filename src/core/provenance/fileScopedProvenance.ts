/**
 * File-scoped within-file provenance over a serializable projection (Spec 70
 * Item 4 / Item 3): package-import seeds → propagation → wrapper functions and
 * classes → DB-returning functions, ≤10 passes, with no AST, no adapter and no
 * source text. Work is split the way Go splits it (`buildGoBindingEnv` =
 * extract, `classifyGoBindings` = classify):
 *
 *   • extract  — a file-scoped language projects everything the fixed point
 *                reads into a serializable {@link FileScopedProvenanceExtract}
 *                (TypeScript: `extractTsWithinFileProvenance`).
 *   • classify — this module runs the fixed point over the projection; what the
 *                language's ecosystem proves arrives as a `HandleCatalog`.
 *
 * The descriptor is a **closed set** — five structured shapes plus an `unproven`
 * residue — not a general expression serializer. It projects exactly the shapes
 * classifyExpressionDescriptor and the wrapper detection dispatch on, and nothing else.
 */

import { classifyRootIdentifier, deriveMemberPath, type Binding, type RootResolutionEnv } from './rootClassification.js';
import type { ProvenanceEvidence } from '../../facts/provenanceEvidence.js';
import type { HandleCatalog } from './handleCatalog.js';

export type { ExpressionDescriptor, PropagationRule, ClassCall } from '../../facts/provenance.js';
import type { ExpressionDescriptor, PropagationRule, ClassCall } from '../../facts/provenance.js';


// ═══════════════════════════════════════════════════════════════════════════
// The descriptor (closed set)
// ═══════════════════════════════════════════════════════════════════════════


// ─── Compile-time residue check ──────────────────────────────────────────────
//
// The descriptor is closed. `Exclude<kind, _HandledDescriptorKind>` is `'unproven'`
// only when every *structured* shape has a classify arm; the `true satisfies …`
// check fails the build the moment a structured kind is added to the union
// without one. Same idiom as `handleIdentification.ts` / `phase/seeded-defects.ts`.

type _HandledDescriptorKind = 'await' | 'new' | 'call' | 'identifier' | 'member';
type _UnhandledDescriptorKind = Exclude<ExpressionDescriptor['kind'], _HandledDescriptorKind>;
true satisfies _UnhandledDescriptorKind extends 'unproven' ? true : never;

// @ts-expect-error — a structured kind lacking a classify arm would widen this to a non-never type
const _missingDescriptorArm: Exclude<_UnhandledDescriptorKind, 'unproven'> = 'unproven';

// ═══════════════════════════════════════════════════════════════════════════
// The extract projection
// ═══════════════════════════════════════════════════════════════════════════


/** One call inside a wrapper function's own body (nested functions excluded). */
export interface OwnCall {
  readonly callee: ExpressionDescriptor | null;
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
 * `identifyHandle` reads when it admits the call.
 *
 * @param ownCalls the function's own calls (nested functions excluded)
 * @param provenanceMap the file's provenance so far
 * @param bindings the file's binding environment
 * @param catalog what the file's ecosystem proves about imported and ambient names
 * @param typeEnv the declared-type inputs, when known
 * @returns the sorted, distinct parameter positions (empty when none)
 */
export function handleSinkPositions(
  ownCalls: readonly OwnCall[],
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
  bindings: ReadonlyMap<string, Binding>,
  catalog: HandleCatalog,
  typeEnv?: HandleTypeEnv,
): number[] {
  const positions = new Set<number>();
  for (const call of ownCalls) {
    if (call.sqlParam === undefined || positions.has(call.sqlParam)) continue;
    if (delegatesToProvenanced(call.callee, provenanceMap, bindings, catalog) || receiverIsTypedHandle(call.callee, bindings, catalog, typeEnv)) {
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
  callee: ExpressionDescriptor | null,
  bindings: ReadonlyMap<string, Binding>,
  catalog: HandleCatalog,
  typeEnv: HandleTypeEnv | undefined,
): boolean {
  if (!typeEnv?.declaredTypePackages || typeEnv.declaredTypePackages.size === 0) return false;
  if (callee?.kind !== 'member') return false;
  const receiver = resolveReceiverRootText(callee.receiver);
  if (!receiver || /^(this|super)\b/.test(receiver)) return false;
  const root = resolveDescriptorRoot(callee);
  if (root === null) return false;
  const env: RootResolutionEnv = {
    catalog,
    provenance: new Map(),
    bindings,
    declaredTypePackages: typeEnv.declaredTypePackages,
    interfaceFields: typeEnv.interfaceFields,
  };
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


/**
 * Everything about one file that DB-handle provenance needs, extracted once from its AST
 * (import seeds, bindings and related tables) so later receiver classification and
 * folding can run with no AST.
 */
export interface FileScopedProvenanceExtract {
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
  readonly returningFunctions: readonly { readonly name: string; readonly returnExprs: readonly ExpressionDescriptor[] }[];
  /**
   * `extractInterfaceFields` — interface / type-alias field types
   * (`Env → { DB: 'D1Database' }`), for the member-chain resolution arm
   * (Spec 70 decision B3). Absent for Go.
   */
  readonly interfaceFields?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** Whether the file is a module: a top-level `import` or `export`, `export {}` included. A
   *  module's interfaces are its own; only a global script's are ambient. */
  readonly isModule?: boolean;
  /** The fields of the interfaces and type aliases a top-level `declare global {}` declares:
   *  global even in a module. */
  readonly globalInterfaceFields?: ReadonlyMap<string, ReadonlyMap<string, string>>;
}

// ═══════════════════════════════════════════════════════════════════════════
// Classify helpers — descriptor mirrors of the provenance.ts node walkers
// ═══════════════════════════════════════════════════════════════════════════

/** Mirror of `lookupEvidence`: evidence for `name`, or null when empty/unprovenanced. */
function lookupEvidence(
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
  name: string | null,
): ProvenanceEvidence | null {
  return name ? provenanceMap.get(name) ?? null : null;
}

/**
 * Mirror of `resolveReceiverText` (the `getMemberExpressionReceiver` descent). A
 * bare identifier yields its name; a member yields its full source text (no further
 * descent — `getNodeText` of the object); a call descends into its callee; anything
 * else (`this`/`super`/literal — all `unproven` here) yields null.
 */
function resolveReceiverRootText(desc: ExpressionDescriptor | null): string | null {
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
function resolveDescriptorRoot(desc: ExpressionDescriptor | null): string | null {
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
  callee: ExpressionDescriptor | null,
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
  bindings: ReadonlyMap<string, Binding>,
  catalog: HandleCatalog,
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
    const env: RootResolutionEnv = { catalog, provenance: new Map(), bindings };
    return classifyRootIdentifier(root, env) !== 'not-handle';
  }

  return false;
}

/** Mirror of `tryProvenancedArgument` (S5f — higher-order wrapper forwards a handle). */
function classifyProvenancedArgument(
  args: readonly ExpressionDescriptor[],
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
  localFunctions: ReadonlySet<string> | undefined,
  calleeName: string,
): ProvenanceEvidence | null {
  if (localFunctions && calleeName && localFunctions.has(calleeName)) return null;

  for (const arg of args) {
    const evidence = classifyExpressionDescriptor(arg, provenanceMap, localFunctions);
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

/** A call's provenance: a provenanced callee or receiver (rules 2/3), or a handle forwarded through an argument (S5f). */
function classifyCall(
  desc: Extract<ExpressionDescriptor, { kind: 'call' }>,
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
  localFunctions: ReadonlySet<string> | undefined,
): ProvenanceEvidence | null {
  const callee = desc.callee;
  if (!callee) return null;

  if (callee.kind === 'identifier') {
    const evidence = lookupEvidence(provenanceMap, callee.name);
    // A DB wrapper's result is data, not a handle; the callee is known, so S5f
    // does not apply (S5f only holds for external factories).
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
 * The DB-provenanced evidence a described expression names: a provenanced
 * `new`, call, identifier or member receiver, with `await` unwrapped.
 * @param desc - The expression, described as plain data.
 * @param provenanceMap - The provenance known so far.
 * @param localFunctions - The file's own function names, which never forward a
 *   handle through an argument; undefined where that guard does not apply.
 * @returns The evidence the expression names, or null when it names none.
 */
export function classifyExpressionDescriptor(
  desc: ExpressionDescriptor,
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
  localFunctions: ReadonlySet<string> | undefined,
): ProvenanceEvidence | null {
  switch (desc.kind) {
    case 'await':
      return desc.operand ? classifyExpressionDescriptor(desc.operand, provenanceMap, localFunctions) : null;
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
  returnExprs: readonly ExpressionDescriptor[],
  provenanceMap: ReadonlyMap<string, ProvenanceEvidence>,
): boolean {
  return returnExprs.some((expr) => {
    let d: ExpressionDescriptor | null = expr;
    while (d && d.kind === 'await') d = d.operand;
    if (!d || d.kind === 'member') return false;
    if (d.kind === 'call' && d.callee?.kind === 'member') return false;
    return classifyExpressionDescriptor(d, provenanceMap, undefined) !== null;
  });
}

/** Apply one projected propagation rule to the map; true when it added a name. The only propagation implementation: provenance.ts's propagateProvenance runs this too. */
function classifyPropagationRule(
  rule: PropagationRule,
  provenanceMap: Map<string, ProvenanceEvidence>,
  localFunctions: ReadonlySet<string>,
): boolean {
  switch (rule.kind) {
    case 'variable-declarator': {
      if (!rule.value) return false;
      const propagated = classifyExpressionDescriptor(rule.value, provenanceMap, localFunctions);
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
      const propagated = classifyExpressionDescriptor(rule.value, provenanceMap, localFunctions);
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
      const propagated = classifyExpressionDescriptor(rule.value, provenanceMap, localFunctions);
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
      const propagated = classifyExpressionDescriptor(rule.value, provenanceMap, localFunctions);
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
  extract: Pick<FileScopedProvenanceExtract, 'propagationRules' | 'localFunctions'>,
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

/** Learn the projection's wrapper functions, then its wrapper classes. */
function detectDbWrappersFromExtract(
  extract: FileScopedProvenanceExtract,
  provenanceMap: Map<string, ProvenanceEvidence>,
  catalog: HandleCatalog,
  typeEnv?: HandleTypeEnv,
): Map<string, ProvenanceEvidence> {
  detectDbWrapperFunctionsFromExtract(extract, provenanceMap, catalog, typeEnv);
  return detectDbWrapperClassesFromExtract(extract, provenanceMap, catalog);
}

/**
 * Mark each projected class whose body constructs a provenanced driver, makes a
 * D1 REST fetch, or delegates to a provenanced callee as a DB wrapper.
 * @param extract - The projection's wrapper classes and bindings.
 * @param provenanceMap - The provenance map to fold wrapper class names into.
 * @param catalog - What the file's ecosystem proves about imported and ambient names.
 * @returns The map with any wrapper classes marked provenanced.
 */
export function detectDbWrapperClassesFromExtract(
  extract: Pick<FileScopedProvenanceExtract, 'wrapperClasses' | 'bindings'>,
  provenanceMap: Map<string, ProvenanceEvidence>,
  catalog: HandleCatalog,
): Map<string, ProvenanceEvidence> {
  for (const cls of extract.wrapperClasses) {
    if (provenanceMap.has(cls.name)) continue;
    const isWrapper = cls.classCalls.some((cc) => {
      if (cc.kind === 'new') {
        return cc.ctorName !== null && provenanceMap.has(cc.ctorName);
      }
      return cc.isD1Rest || delegatesToProvenanced(cc.callee, provenanceMap, extract.bindings, catalog);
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
 * classify-side fixed point (`classifyFileScopedProvenance`) additionally scans
 * classes and returning functions, so the two need distinct mirrors.
 * @param extract - The provenance-free within-file projection (wrapper functions).
 * @param provenanceMap - The provenance map to fold wrapper names into.
 * @param catalog - What the file's ecosystem proves about imported and ambient names.
 * @param typeEnv - The declared-type inputs for the handle sink, when known.
 * @returns The map with any function wrappers marked provenanced.
 */
export function detectDbWrapperFunctionsFromExtract(
  extract: FileScopedProvenanceExtract,
  provenanceMap: Map<string, ProvenanceEvidence>,
  catalog: HandleCatalog,
  typeEnv?: HandleTypeEnv,
): Map<string, ProvenanceEvidence> {
  const handleTypes = handleTypeEnvOf(extract, typeEnv);
  extract.wrapperFunctions.forEach((fn, i) => {
    const sinks = handleSinkPositions(fn.ownCalls, provenanceMap, extract.bindings, catalog, handleTypes);
    if (provenanceMap.has(fn.name)) {
      growWrapperSqlParams(provenanceMap, fn.name, sinks);
      return;
    }
    const isWrapper =
      sinks.length > 0 ||
      fn.ownCalls.some((call) => call.isD1Rest || delegatesToProvenanced(call.callee, provenanceMap, extract.bindings, catalog));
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
function handleTypeEnvOf(extract: FileScopedProvenanceExtract, typeEnv: HandleTypeEnv | undefined): HandleTypeEnv | undefined {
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

/** Mark each projected function whose return is a provenanced construction as DB-returning. */
function detectDbReturningFunctionsFromExtract(
  extract: FileScopedProvenanceExtract,
  provenanceMap: Map<string, ProvenanceEvidence>,
): Map<string, ProvenanceEvidence> {
  for (const fn of extract.returningFunctions) {
    if (provenanceMap.has(fn.name)) continue;
    // No localFunctions here: S5f's local-function guard does not apply to a
    // return check (the canonical imported-factory case must still fire).
    const returnsProvenanced = fn.returnExprs.some(
      (expr) => classifyExpressionDescriptor(expr, provenanceMap, undefined) !== null,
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
 * The within-file provenance fixed point over a serializable projection, with
 * no AST: import seeds, then propagation, wrappers and returned constructions
 * until no new name is proven.
 * @param extract - The provenance-free within-file projection to classify.
 * @param catalog - What the file's ecosystem proves about imported and ambient names.
 * @param extraSeeds - Additional cross-file provenanced names to seed the map with.
 * @param typeEnv - The declared-type inputs for the handle sink, when known.
 * @returns The file's provenance map after the fixed point converges.
 */
export function classifyFileScopedProvenance(
  extract: FileScopedProvenanceExtract,
  catalog: HandleCatalog,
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
    prov = detectDbWrappersFromExtract(extract, prov, catalog, typeEnv);
    prov = detectDbReturningFunctionsFromExtract(extract, prov);
    if (prov.size === before) break;
  }
  return prov;
}
