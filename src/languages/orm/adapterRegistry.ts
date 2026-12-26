/**
 * ORM Adapter Registry — Spec 15 R2
 *
 * Singleton registry for ORM adapters. Follows the same pattern as
 * LanguageRegistry: adapters register by name + file extensions, and
 * the registry resolves the correct adapter for a given file.
 */

import type { OrmAdapter } from './types.js';

/**
 * Orm adapter registry.
 */
export class OrmAdapterRegistry {
  private static instance: OrmAdapterRegistry;
  private adapters = new Map<string, OrmAdapter>();

  private constructor() {}

  /**
   * Get instance.
   * @returns
   */
  static getInstance(): OrmAdapterRegistry {
    if (!OrmAdapterRegistry.instance) {
      OrmAdapterRegistry.instance = new OrmAdapterRegistry();
    }
    return OrmAdapterRegistry.instance;
  }

  /**
   * Register an ORM adapter.
   * @param adapter
   */
  registerAdapter(adapter: OrmAdapter): void {
    this.adapters.set(adapter.name, adapter);
  }

  /**
   * Every adapter that supports the file. Several ORMs share an extension
   * (Drizzle and Prisma both read `.ts`), and each gates on its own import, so
   * the extension alone cannot choose one.
   * @param filePath - The file's path.
   * @returns The adapters whose `supportsFile` accepts it, in registration order.
   */
  getAdaptersForFile(filePath: string): OrmAdapter[] {
    return [...this.adapters.values()].filter((a) => a.supportsFile(filePath));
  }

}
