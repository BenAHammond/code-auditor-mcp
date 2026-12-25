/**
 * Seeding provenance from a file's imports: every name a file imports from a
 * matched package starts as provenanced. The import list comes from the
 * adapter, so the reading holds for every language; which packages match is
 * the caller's (a language's database packages, the configured validators).
 */

import type { AST, LanguageAdapter } from '../types.js';
import type { ProvenanceEvidence } from '../../facts/provenanceEvidence.js';

/**
 * The base npm package name of a module specifier — `pg` for `pg`/`pg/lib`,
 * `@neondatabase/serverless` for `@neondatabase/serverless` and its subpaths,
 * `mysql2` for `mysql2/promise`. Used to stamp {@link ProvenanceEvidence.packageName}
 * with the exact key `dialectForPackage` maps, so a subpath import still resolves
 * to its driver's dialect.
 */
function basePackageName(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.slice(0, 2).join('/');
  }
  return specifier.split('/')[0];
}

/**
 * Extract the identifiers imported from any package matched by `matchesPackage`.
 * An import like `import Database from 'better-sqlite3'` produces `Database` as
 * provenanced with reason "package". Shared by the DB and validator variants,
 * which differ only in the package predicate.
 *
 * `handleTypesFor` is the Decision A type filter. It maps a matched specifier to
 * the package's handle-name set, or `undefined` when the caller wants no type
 * filter (the validator variant — a validator package's every export is a
 * validator). When the set is present, a *named* import seeds only if its
 * original export name (`spec.name`, not the local alias) is in the set; a
 * default or namespace import seeds unconditionally, because a DB package's
 * default/namespace *is* its handle and tree-sitter records no original export
 * name for a default import to match. This is what stops
 * `import { KVNamespace } from '@cloudflare/workers-types'` from seeding while
 * `import { D1Database }` still does.
 *
 * @param ast
 * @param adapter
 * @param matchesPackage
 * @param handleTypesFor
 * @returns
 */
export function extractProvenancedImports(
  ast: AST,
  adapter: LanguageAdapter,
  matchesPackage: (specifier: string) => boolean,
  handleTypesFor: (specifier: string) => ReadonlySet<string> | undefined = () => undefined,
): Map<string, ProvenanceEvidence> {
  const seedMap = new Map<string, ProvenanceEvidence>();
  const imports = adapter.extractImports(ast);

  for (const imp of imports) {
    const specifier = imp.source;
    if (!matchesPackage(specifier)) continue;

    const handleTypes = handleTypesFor(specifier);
    for (const spec of imp.specifiers) {
      // Decision A: a named import seeds only when the package's manifest lists
      // the original export name as a handle. Default/namespace imports seed
      // unconditionally (see the doc above).
      if (handleTypes && !spec.isDefault && !spec.isNamespace && !handleTypes.has(spec.name)) continue;

      const localName = spec.alias ?? spec.name;
      const label = spec.isDefault
        ? `default import from ${specifier}`
        : spec.isNamespace
          ? `namespace import from ${specifier}`
          : `named import from ${specifier}`;

      // Don't overwrite existing evidence (first import wins for dedup)
      if (!seedMap.has(localName)) {
        seedMap.set(localName, {
          identifier: localName,
          reason: 'package',
          source: label,
          chain: [],
          packageName: basePackageName(specifier),
        });
      }
    }
  }

  return seedMap;
}
