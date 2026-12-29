/**
 * Spec 70 Item 4 (2a) — the per-file `within-file-provenance` producer.
 *
 * The extract half of the TS/Go within-file-provenance split. Each format's
 * {@link ResolutionImplementation} exposes `extract(ast, adapter, sourceCode)`
 * (the seam extended in Step 2), which projects everything the within-file
 * fixed point reads into a serializable descriptor carrying no live node. This
 * producer calls that seam and re-projects the two `interface`/`Map`/`Set`
 * members the seam cannot serialize — `seeds` (Map) and `localFunctions` (Set)
 * on the TS arm, and the `imports`/`bindings` Maps on the Go arm — into the
 * §4-serializable `WithinFileProvenanceFact` shape.
 *
 * Using the exact seam extractor (not a re-implementation) makes the per-file
 * projection byte-identical to what `classify(extract(ast, …))` re-derives, so
 * the corpus `receiver-provenance` producer can rehydrate it with no translation
 * and no AST. This producer is the serialization boundary that lets the corpus fixed point read
 * the extract without re-parsing the file.
 */

import type { ReaderFile } from '../readerFile.js';
import type { WithinFileProvenanceFact, ProvenanceEvidenceFact, WithinFileOwnCall, TsBindingFact, InterfaceFieldFact } from '../../facts/provenance.js';
import type { ProvenanceEvidence } from './provenance.js';
import type { OwnCall } from '../../core/provenance/fileScopedProvenance.js';
import type { Binding } from '../../core/provenance/rootClassification.js';
import { resolutionFor } from './handleIdentification.js';

/** Project a `ProvenanceEvidence` (interface) into its §4-serializable `type`.
 *  Exported so the `receiver-provenance` corpus producer projects the fixed
 *  point's `Map<string, ProvenanceEvidence>` through the *same* mapping — one
 *  projection, not two that could drift.
 * @param e - The interface-form evidence to project into its serializable type.
 * @returns The §4-serializable `ProvenanceEvidenceFact`, with `packageName`
 *   present only when the evidence carries one. */
export function evidenceToFact(e: ProvenanceEvidence): ProvenanceEvidenceFact {
  const base = {
    identifier: e.identifier,
    reason: e.reason,
    source: e.source,
    chain: [...e.chain],
  };
  return {
    ...base,
    ...(e.packageName === undefined ? {} : { packageName: e.packageName }),
    ...(e.callResultIsData ? { callResultIsData: true as const } : {}),
    ...(e.sqlParams && e.sqlParams.length > 0 ? { sqlParams: [...e.sqlParams] } : {}),
  };
}

/** Project an `OwnCall` (interface) into its §4-serializable `type`. */
function ownCallToFact(c: OwnCall): WithinFileOwnCall {
  return c.sqlParam !== undefined ? { callee: c.callee, isD1Rest: c.isD1Rest, sqlParam: c.sqlParam } : { callee: c.callee, isD1Rest: c.isD1Rest };
}

/** An interface-field map as facts: `Env → { DB: 'D1Database' }` → `{ name: 'Env', fields: [{ name: 'DB', typeText: 'D1Database' }] }`. */
function interfaceFieldFacts(map: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined): InterfaceFieldFact[] {
  return [...(map ?? new Map<string, ReadonlyMap<string, string>>()).entries()].map(([name, fields]) => ({
    name,
    fields: [...fields.entries()].map(([field, typeText]) => ({ name: field, typeText })),
  }));
}

/** Project a `Binding` (interface) into its §4-serializable `type`. Exported so the
 *  `receiver-activity` producer projects its bindings through the *same* mapping —
 *  one projection, not two that could drift (the `receiver-activity` fact also
 *  carries the binding env for the build-side `classifyBuildProvenance`).
 * @param name - The bound name.
 * @param b - The interface-form binding to project.
 * @returns The §4-serializable `TsBindingFact`, omitting absent optional fields. */
export function bindingToFact(name: string, b: Binding): TsBindingFact {
  return {
    name,
    kind: b.kind,
    ...(b.source !== undefined ? { source: b.source } : {}),
    ...(b.importKind !== undefined ? { importKind: b.importKind } : {}),
    ...(b.importedName !== undefined ? { importedName: b.importedName } : {}),
    ...(b.typeText !== undefined ? { typeText: b.typeText } : {}),
    ...(b.typePath !== undefined ? { typePath: b.typePath } : {}),
    ...(b.value !== undefined ? { value: b.value } : {}),
    ...(b.returnTypeText !== undefined ? { returnTypeText: b.returnTypeText } : {}),
    ...(b.scope !== undefined ? { scope: b.scope } : {}),
  };
}

/**
 * One file's within-file provenance, as a single `WithinFileProvenanceFact`.
 *
 * @param file - The parsed code file whose within-file provenance is projected.
 * @returns A one-element array carrying the file's TS or Go provenance
 *   projection, or `[]` for a format with no executable receiver (the producer
 *   is only ever registered for the four code formats).
 */
export function extractWithinFileProvenance(file: ReaderFile): WithinFileProvenanceFact[] {

  const impl = resolutionFor(file.format);
  const extract = impl.extract(file.ast, file.adapter, file.source);

  if (extract.kind === 'none') return [];

  if (extract.kind === 'file-scoped') {
    return [
      {
        file: file.file,
        format: file.format as 'typescript' | 'tsx' | 'javascript',
        fileScoped: {
          seeds: [...extract.projection.seeds.values()].map(evidenceToFact),
          bindings: [...extract.projection.bindings.entries()].map(([name, b]) => bindingToFact(name, b)),
          localFunctions: [...extract.projection.localFunctions],
          propagationRules: extract.projection.propagationRules,
          wrapperFunctions: extract.projection.wrapperFunctions.map((fn) => ({
            name: fn.name,
            ownCalls: fn.ownCalls.map(ownCallToFact),
            ...(fn.sqlParams && fn.sqlParams.length > 0 ? { sqlParams: [...fn.sqlParams] } : {}),
            ...(fn.forwards && fn.forwards.length > 0 ? { forwards: fn.forwards } : {}),
          })),
          wrapperClasses: extract.projection.wrapperClasses,
          returningFunctions: extract.projection.returningFunctions,
          interfaceFields: interfaceFieldFacts(extract.projection.interfaceFields),
          ...(extract.projection.isModule ? { isModule: true as const } : {}),
          ...(extract.projection.globalInterfaceFields?.size ? { globalInterfaceFields: interfaceFieldFacts(extract.projection.globalInterfaceFields) } : {}),
        },
      },
    ];
  }

  return [
    {
      file: file.file,
      format: 'go',
      packageScoped: {
        imports: [...extract.projection.imports.entries()].map(([name, source]) => ({ name, source })),
        bindings: [...extract.projection.bindings.entries()].map(([name, binding]) => ({ name, binding })),
      },
    },
  ];
}
