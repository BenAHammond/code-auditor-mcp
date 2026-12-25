/**
 * Part 2b — the manifest staleness self-check. The package manifest does not
 * participate in classification: a receiver classifies as a DB handle by
 * declaration resolution and SQL-argument evidence, never by whether the project
 * names the package. The manifest is a *staleness report*: "our list names X,
 * this project doesn't depend on it", emitted as a diagnostic, affecting no
 * verdict.
 *
 * Each language declares its package ecosystem on its adapter (the manifest
 * file, how to read its dependency names, and the database packages its
 * resolution lists name); this module names no language and reads every
 * registered ecosystem the same way.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';
import type { PackageEcosystem } from '../languages/languageSupportTypes.js';

/** One stale entry: a package our ecosystem list names that the project doesn't. */
export interface ManifestStaleEntry {
  /** The ecosystem's id (`ts`, `go`). */
  ecosystem: string;
  /** The package name (npm) or import path (Go) our list carries. */
  package: string;
  /** Absolute path to the manifest the comparison was made against. */
  manifestPath: string;
}

/** One ecosystem's manifest as read from the project. */
export interface EcosystemManifest {
  readonly ecosystem: PackageEcosystem;
  /** Absolute path to the manifest. */
  readonly path: string;
  /** The dependency names it declares. */
  readonly names: ReadonlySet<string>;
}

/** The registered languages' package ecosystems, each once, in registration order. */
function registeredEcosystems(): PackageEcosystem[] {
  const seen = new Set<PackageEcosystem>();
  for (const adapter of LanguageRegistry.getInstance().getAllAdapters()) {
    if (adapter.ecosystem) seen.add(adapter.ecosystem);
  }
  return [...seen];
}

/**
 * Read each registered ecosystem's manifest at the project root. A missing or
 * unreadable manifest contributes nothing: no manifest means nothing to compare
 * against, which produces no staleness (see {@link computeManifestStaleness}).
 *
 * @param projectRoot — the project root holding the manifests.
 * @returns the manifests actually read.
 */
export async function readProjectManifest(projectRoot: string): Promise<EcosystemManifest[]> {
  const manifests: EcosystemManifest[] = [];
  for (const ecosystem of registeredEcosystems()) {
    const file = path.join(projectRoot, ecosystem.manifest);
    try {
      manifests.push({ ecosystem, path: file, names: new Set(ecosystem.dependencies(await readFile(file, 'utf-8'))) });
    } catch {
      // absent or unreadable: nothing to compare this ecosystem's list against
    }
  }
  return manifests;
}

/**
 * The gap between our ecosystem lists and the project's manifests: every
 * database package an ecosystem lists that the project does not depend on.
 * Only ecosystems whose manifest exists are compared. Affects no verdict.
 *
 * @param manifests — the manifests read from the project.
 * @returns the stale entries, ecosystem by ecosystem.
 */
export function computeManifestStaleness(manifests: readonly EcosystemManifest[]): ManifestStaleEntry[] {
  // A name any manifest declares counts as depended on (as before: one union).
  const declared = new Set(manifests.flatMap((m) => [...m.names]));
  return manifests.flatMap((m) => [...m.ecosystem.databasePackages]
    .filter((pkg) => !declared.has(pkg))
    .map((pkg) => ({ ecosystem: m.ecosystem.id, package: pkg, manifestPath: m.path })));
}
