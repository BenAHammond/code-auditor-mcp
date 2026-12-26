/**
 * Spec 70 Item 4 (step 3) — the per-file `schema-usage-candidates` producer.
 *
 * The extract half of the corpus `schema-usage` reduction. The legacy
 * `schema-usage` producer ran `findTableReferences` — six strategies — then
 * re-homed each `TableReference` to its enclosing function. Four of the six
 * strategies are provenance-free (ORM, query-builder, collection-adapter, and the
 * dead `.sql` arm); two (tagged-template, DB-call) need the cross-file
 * `dbProvenanced` seed that only the `receiver-provenance` fixed point supplies.
 * The collapse splits them the same way `query-site-candidates` did:
 *
 *   • the provenance-free references are extracted *and re-homed* here while the
 *     AST lives (via `findClosestNodeAt` + `findEnclosingFunctionIdentity`, the
 *     exact legacy re-home);
 *   • the two provenance-dependent strategies emit raw candidates the corpus
 *     producer re-admits (`identifyHandle` over `classifyBuildProvenance`'s
 *     re-derived `dbProvenanced`) and re-homes via the projected `functions`
 *     spans.
 *
 * `hasSqlTag` is the one gate input a corpus producer cannot re-derive (it scans
 * source text). `sourceCode` travels with the fact so `parseSqlTables` can anchor
 * each SQL string against it verbatim (its contract throws on a missing match).
 */

import type { ReaderFile } from '../readerFile.js';
import type { ASTNode, LanguageAdapter } from '../types.js';
import type { DbCallCandidate, FunctionSpanFact, SchemaUsageCandidatesFact, SchemaUsageFact, StringFragmentFact, TaggedTemplateCandidate, TableReference } from '../../facts/schema.js';
import {
  extractOrmRefs,
  extractQueryBuilderRefs,
  extractCollectionAdapterRefs,
  resolveQuerySql,
  readSqlArguments,
  sqlParameterOwner,
  extractEnclosingFunctionSpans,
  extractStringFragmentSpans,
  getCallee,
  getTemplateText,
  getFirstStringArgument,
  getCallLocation,
  hasTemplateArgument,
} from './tableReferences.js';
import { receiverIsThisRooted } from './dataAccessSyntax.js';
import { findClosestNodeAt } from './dynamicSqlCandidates.js';
import { findEnclosingFunctionIdentity } from '../functionIdentity.js';
import {
  getCallExpressionCallee,
  getMemberExpressionReceiver,
  extractMemberExpressionProperty,
} from '../provenance/provenance.js';
import { resolveReceiverRoot } from '../provenance/receiverRoot.js';
import { extractImportSpecifiers } from './importSpecifiers.js';
import { SQL_TAG_NAMES, hasSqlTag } from '../sql/sqlTags.js';
import { chainRootInTransaction } from '../handedReceiver.js';
import { vocabularyOf } from '../vocabulary.js';

/** Re-home one provenance-free `TableReference` to a `SchemaUsageFact` — the exact
 *  legacy re-home (`findClosestNodeAt` + `findEnclosingFunctionIdentity`). The
 *  identity is never null for an adapter-backed file, so the `schema-file` arm is
 *  unreachable here (it only served the dead `.sql` strategy). */
function rehomeRef(ref: TableReference, file: ReaderFile): SchemaUsageFact {
  const node = findClosestNodeAt(file.ast.root, ref.location, file.adapter);
  const identity = node ? findEnclosingFunctionIdentity(node, file.adapter, file.file) : null;
  const functionName =
    identity == null
      ? file.file.endsWith('.sql') || file.file.includes('/migrations/')
        ? 'schema-file'
        : 'top-level'
      : identity.topLevel
        ? 'top-level'
        : identity.name;
  return {
    tableName: ref.table,
    filePath: file.file,
    functionName,
    functionStartLine: identity?.startLine ?? null,
    functionStartColumn: identity?.startColumn ?? null,
    usageType: ref.type,
    line: ref.location.line,
    column: ref.location.column,
    rawQuery: ref.context,
    origin: ref.origin,
    ...(ref.schema ? { schemaName: ref.schema } : {}),
    ...(ref.quoted ? { quoted: true } : {}),
    ...(ref.handedHandle ? { handedHandle: true } : {}),
  };
}

/** `{ resultDiscarded: true }` when the adapter says nothing reads the call's
 *  result, else nothing: the field is omitted when it is read or unknown. */
function discarded(call: ASTNode, adapter: LanguageAdapter): { resultDiscarded?: true } {
  return adapter.callResultDiscarded?.(call) ? { resultDiscarded: true } : {};
}

/**
 * One file's un-gated schema-usage candidates.
 *
 * @param file - The parsed file whose schema-usage candidates are projected.
 * @returns A one-element array carrying the candidates.
 */
export function extractSchemaUsageCandidates(file: ReaderFile): SchemaUsageCandidatesFact[] {
  const { ast, adapter, source } = file;

  // The provenance-free references, extracted + re-homed now.
  const allOrmRefs = extractOrmRefs(ast, adapter, source);
  const direct = allOrmRefs.filter((ref) => ref.relation === undefined && !ref.withKey);
  const ormRefs = direct.filter((ref) => !ref.objectOnly).map((ref) => rehomeRef(ref, file));
  const ormObjectRefs = direct.filter((ref) => ref.objectOnly).map((ref) => rehomeRef(ref, file));
  const ormRelations = allOrmRefs
    .filter((ref) => ref.relation !== undefined)
    .map((ref) => ({ key: ref.relation!, read: rehomeRef(ref, file) }));
  const ormWithKeys = [...new Set(allOrmRefs.filter((ref) => ref.withKey).map((ref) => ref.table))];
  const queryBuilderRefs = extractQueryBuilderRefs(ast, adapter, source).map((ref) => rehomeRef(ref, file));
  const packageConstants = adapter.packageConstants?.(ast);
  const collectionAdapterRefs = extractCollectionAdapterRefs(ast, adapter, source).map((ref) =>
    rehomeRef(ref, file),
  );

  // The enclosing-function spans the corpus producer re-homes against.
  const functions: FunctionSpanFact[] = extractEnclosingFunctionSpans(ast, adapter);

  // The string-fragment spans the corpus producer re-homes *top-level* references
  // against (the deepest node `findClosestNodeAt` returns for a table name inside
  // a SQL string is a `string_fragment`, whose start is the top-level coordinate).
  const stringFragments: StringFragmentFact[] = extractStringFragmentSpans(ast, adapter);

  // Strategy (1) — tagged templates (`sql`SELECT …``). The tag-name gate mirrors
  // `extractTaggedTemplateRefs`' predicate; the provenance-free tag is captured,
  // and the corpus producer resolves the per-site dialect from the tag's package.
  const sqlTags: readonly string[] = SQL_TAG_NAMES;
  const tagged: TaggedTemplateCandidate[] = [];
  for (const callNode of adapter.findNodes(ast, {
    custom: (node) => {
      if (adapter.callTarget(node) === null) return false;
      const callee = getCallee(node, adapter, source);
      if (!callee || !sqlTags.includes(callee)) return false;
      return hasTemplateArgument(node, adapter);
    },
  })) {
    const templateText = getTemplateText(callNode, adapter, source);
    if (!templateText) continue;
    const tagName = getCallee(callNode, adapter, source);
    if (!tagName) continue;
    tagged.push({ tagName, templateText, location: getCallLocation(callNode), ...discarded(callNode, adapter) });
  }

  // Strategy (2) — DB-call patterns. Only the *structural* half of `dbCallVerdict`
  // runs here (callee shape, method gate, root gate); the provenance-dependent
  // admission (`identifyHandle`) is deferred to the corpus producer, which
  // re-derives `dbProvenanced` and re-folds the verdict. Resolvable SQL is carried
  // as `sqlText`; an unresolvable argument is carried as `unresolved` (Spec 70 1b)
  // so the corpus-side reduction can re-admit the call and emit the
  // `unresolved-query` diagnostic instead of silently dropping it.
  const dbCalls: DbCallCandidate[] = [];
  // The only bare callees that can carry learned SQL parameter positions: a
  // function declared in this file (a wrapper learned here) or an imported name
  // (a wrapper learned in its module and seeded across the import). Argument
  // readings are carried for calls to these alone.
  const wrapperCandidates = new Set<string>(vocabularyOf(adapter, 'receiverInference').localFunctionNames(ast, adapter, source));
  for (const imp of extractImportSpecifiers(file)) {
    for (const spec of imp.specifiers) wrapperCandidates.add(spec.alias ?? spec.name);
  }
  // A language whose bare calls reach any function of the package has no
  // closed candidate set: every bare call may be a wrapper call.
  const forwardsAcrossFiles = adapter.vocabulary?.sqlForwarding?.packageScoped === true;
  for (const callNode of adapter.findNodes(ast, { custom: (n) => adapter.callTarget(n) !== null })) {
    const callee = getCallExpressionCallee(callNode, adapter);
    if (!callee) continue;

    if (adapter.isIdentifier(callee)) {
      const name = adapter.getNodeText(callee, source);
      if (!name) continue;
      const sqlArgument = getFirstStringArgument(callNode, adapter, source);
      const resolved = resolveQuerySql(callNode, ast, adapter, source);
      // A bare call may be a wrapper whose SQL parameter positions are learned
      // only once provenance is: carry every argument's reading for it.
      const args = forwardsAcrossFiles || wrapperCandidates.has(name) ? readSqlArguments(callNode, ast, adapter, source) : null;
      if (resolved.sqlText === null && resolved.unresolved === null && args === null) continue;
      dbCalls.push({
        calleeType: 'identifier',
        name,
        sqlArgument,
        sqlText: resolved.sqlText,
        ...(resolved.sqlTexts ? { sqlTexts: resolved.sqlTexts } : {}),
        unresolved: resolved.unresolved,
        location: getCallLocation(callNode),
        ...discarded(callNode, adapter),
        ...(args !== null ? { args } : {}),
      });
      continue;
    }

    if (adapter.memberAccess(callee) === null) continue;
    const method = extractMemberExpressionProperty(callee, adapter, source);
    if (!method) continue;
    const root = resolveReceiverRoot(callee, adapter, source);
    if (root === null) continue;
    const sqlArgument = getFirstStringArgument(callNode, adapter, source);
    const resolved = resolveQuerySql(callNode, ast, adapter, source);
    if (resolved.sqlText === null && resolved.unresolved === null) continue;
    // An unresolved SQL argument that is the enclosing function's own parameter
    // may be a pass-through once provenance says that function learned it.
    const sqlParamOf = resolved.unresolved !== null ? sqlParameterOwner(callNode, adapter, source) : null;
    // A method wrapper's caller: the key its receiver's type names, with every
    // argument's reading for the positions that method learns.
    const wrapperKey = adapter.vocabulary?.sqlForwarding?.memberCallKey?.(callNode) ?? null;
    const args = wrapperKey !== null ? readSqlArguments(callNode, ast, adapter, source) : null;
    dbCalls.push({
      calleeType: 'member',
      method,
      root,
      receiver: getMemberExpressionReceiver(callee, adapter, source),
      thisField: receiverIsThisRooted(callee, adapter),
      sqlArgument,
      sqlText: resolved.sqlText,
      ...(resolved.sqlTexts ? { sqlTexts: resolved.sqlTexts } : {}),
      unresolved: resolved.unresolved,
      location: getCallLocation(callNode),
      ...discarded(callNode, adapter),
      ...(sqlParamOf ? { sqlParamOf } : {}),
      ...(wrapperKey !== null && args !== null ? { wrapperKey, args } : {}),
      ...(chainRootInTransaction(callee, adapter, source) ? { handedHandle: true } : {}),
    });
  }

  return [
    {
      file: file.file,
      sourceCode: source,
      format: vocabularyOf(file.adapter, 'dataAccess').format,
      hasSqlTag: hasSqlTag(source),
      functions,
      stringFragments,
      tagged,
      dbCalls,
      ormRefs,
      ormObjectRefs,
      ormRelations,
      ormWithKeys,
      queryBuilderRefs,
      collectionAdapterRefs,
      ...(packageConstants && Object.keys(packageConstants).length > 0 ? { packageConstants } : {}),
    },
  ];
}

