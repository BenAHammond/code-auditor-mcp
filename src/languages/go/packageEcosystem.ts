/**
 * The Go modules ecosystem: go.mod's `require` lines and the database import
 * paths goResolution.ts lists.
 */
import type { PackageEcosystem } from '../languageSupportTypes.js';
import { parseGoRequires } from './goModules.js';
import { GO_DB_PACKAGES } from './goResolution.js';

/** The Go modules ecosystem the Go adapter declares. */
export const GO_MODULES_ECOSYSTEM: PackageEcosystem = {
  id: 'go',
  manifest: 'go.mod',
  dependencies: (text) => parseGoRequires(text),
  databasePackages: GO_DB_PACKAGES,
};
