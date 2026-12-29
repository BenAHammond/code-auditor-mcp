/**
 * Plain facts about every function a file declares (its index row: location, size, calls, discharges), as each language's reader projects them.
 */

import type { CallDischarge } from './calls.js';

/** The receiver of one method declaration. */
export interface GoReceiver {
  /** The receiver variable (`s` in `func (s *Service) …`), or null when the
   *  declaration leaves it out (`func (Service) …`) or blank (`_`). */
  name: string | null;
  /** The declared type's name, without pointer or type parameters
   *  (`*Service` and `Service[T]` are both `Service`). */
  type: string;
  /** How many parameters and results the method takes, when read: an
   *  interface it implements must list the same counts. */
  arity?: GoArity;
}

/**
 * What a Go function's own code proves about a parameter's or local's type:
 * the type it is declared with or built as (`*timed`, `repo.Row`), or the
 * function whose first result it holds (`newTimed`, `repo.New`).
 */
export type GoLocalType = { readonly type: string } | { readonly from: string };

/** A Go signature's parameter and result counts (`(a, b int) error` is 2 and 1). */
export interface GoArity {
  parameters: number;
  results: number;
  /**
   * Each parameter's then each result's type text, package qualifiers and
   * spaces removed (`svc.Query` and `Query` read alike). Absent
   * when a type parameter can stand in a position (a generic interface or
   * receiver), where texts need not match.
   */
  types?: readonly string[];
}

/** One deferred release: `defer R.method()` and the methods called on R before it. */
export interface DeferredRelease {
  receiver: string;
  method: string;
  after: string[];
}


/**
 * One function/method/component row, as the `function-index` producer extracts
 * it (§3.2 re-homes `createFunctionIndexVisitor`). This is the serializable
 * projection of the visitor's `FunctionIndexEntry`, widened with the fields the
 * conventions rules read that were previously fetched from the DB:
 * `entityType`/`componentType` (naming's `NamingFunctionRow`) and
 * `functionCalls` (usage-pair's `FunctionCallRow`). The DB-assigned `id` is
 * dropped — a function's identity is `(file, name, line)`, which is what the
 * diff-scoped content hash keys on. `is_exported` is a boolean here, not the
 * DB's 0/1.
 */
/** A function's parameter: its name, declared type, whether a caller may omit it, and its default. */
export interface ParameterInfo {
  name: string;
  type?: string;
  optional: boolean;
  defaultValue?: string;
}

/**
 * One function, method or component as the `function-index` fact records it: location,
 * kind, export status, complexity, body and signature details. Call-graph, documentation
 * and test rules read it.
 */
export type FunctionIndexFact = {
  file: string;
  name: string;
  line: number;
  endLine: number;
  entityType: 'function' | 'method' | 'component';
  componentType: string | null;
  isExported: boolean;
  /** The names a function exported only through its file's export clause is
   *  exported under (`export { get_user as getUser }` → [getUser]); absent otherwise. */
  exportedAs?: string[];
  complexity: number;
  body: string | null;
  /** The parameters in order, with their declared types (the adapter's `functionParameters`); absent when not read. */
  parameters?: ParameterInfo[];
  /** The declared return type as written (the adapter's `functionReturnType`); absent when it declares none. */
  returnType?: string;
  /** The function's doc comment as the language writes it (a JSDoc block, Go
   *  `//` lines), from the adapter's `getDocumentation`; absent when it has none. */
  doc?: string;
  /** What the body's error handling does with the error (`try-catch`,
   *  `if-err-return`, …), or null when it has none or the language's shapes
   *  are not read (errorHandlingShape.ts). */
  errorHandlingShape: string | null;
  functionCalls: string[];
  /** Every call with its line, in source order: where each of
   *  `functionCalls` is made (the shape Lua's function rows store), so a
   *  finding about a call can point at it. */
  callSites: Array<{ callee: string; line: number }>;
  /** The imported local names this function's body uses, in first-use order —
   *  the phase-parse equivalent of `functions.used_imports` (Item 4 2b): every
   *  name reference (`adapter.isIdentifier`) under the function whose text is one
   *  of the file's import local names (functionIndex `usedImportNames`). */
  usedImports: string[];
  /** Go: each `defer R.m()` with the methods called on R before it (the
   *  acquire it releases — `goDeferredReleases`). Empty for other languages. */
  deferredReleases: DeferredRelease[];
  /** (antecedent, consequent) callee pairs where the consequent is called on
   *  the value the antecedent's call bound (`tx, _ := Begin()` … `tx.Commit()`)
   *  — the evidence that makes a usage pair an obligation (`callDischarges`). */
  callDischarges: CallDischarge[];
  /** Methods only: the receiver, so a call through it can be followed to the
   *  type it names — a Go method's (`goReceiver`; `s.Store.Get`), or a
   *  TypeScript class method's, as `this` and its class (`tsClassMethod`). */
  receiver?: GoReceiver;
  /** Go only: the parameters and locals whose type the function's code
   *  proves, by name (`goLocals`), so a call through one can be followed
   *  like a call through the receiver. A name given two types is left out. */
  goLocals?: Readonly<Record<string, GoLocalType>>;
  /** When the function first returns a value it already holds — a cache hit
   *  (`goHeldValueLine`, `tsHeldValueLine`): the line that check ends on, and
   *  the calls made only after it, so only on a miss. */
  onMiss?: { after: number; calls: string[] };
  language: string;
};
