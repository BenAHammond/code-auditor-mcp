/**
 * The npm ecosystem: package.json's dependency groups and the database
 * packages tsEcosystem.ts lists.
 */
import type { PackageEcosystem } from '../languageSupportTypes.js';
import { DB_PACKAGES } from '../provenance/tsEcosystem.js';

/** The npm ecosystem the TypeScript adapter declares. */
export const NPM_ECOSYSTEM: PackageEcosystem = {
  id: 'ts',
  manifest: 'package.json',
  dependencies(text) {
    const pkg = JSON.parse(text) as Record<'dependencies' | 'devDependencies' | 'peerDependencies', Record<string, unknown> | undefined>;
    return [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies].flatMap((group) => Object.keys(group ?? {}));
  },
  databasePackages: DB_PACKAGES,
};
