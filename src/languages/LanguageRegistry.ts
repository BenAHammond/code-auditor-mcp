/**
 * Registry for managing language adapters
 */

import type { LanguageAdapter } from './types.js';
import path from 'path';

/**
 * Language registry.
 */
export class LanguageRegistry {
  private static instance: LanguageRegistry;
  private adapters = new Map<string, LanguageAdapter>();
  private extensionMap = new Map<string, LanguageAdapter>();
  
  private constructor() {}
  
  /**
   * Get singleton instance
    * @returns
   */
  static getInstance(): LanguageRegistry {
    if (!LanguageRegistry.instance) {
      LanguageRegistry.instance = new LanguageRegistry();
    }
    return LanguageRegistry.instance;
  }
  
  /**
   * Register a language adapter
    * @param adapter
   */
  registerAdapter(adapter: LanguageAdapter): void {
    this.adapters.set(adapter.name, adapter);
    
    // Map file extensions to adapter
    for (const ext of adapter.fileExtensions) {
      this.extensionMap.set(ext.toLowerCase(), adapter);
    }
  }
  
  /**
   * Unregister a language adapter
    * @param name
   */
  unregisterAdapter(name: string): void {
    const adapter = this.adapters.get(name);
    if (adapter) {
      // Remove extension mappings
      for (const ext of adapter.fileExtensions) {
        this.extensionMap.delete(ext.toLowerCase());
      }
      this.adapters.delete(name);
    }
  }
  
  /**
   * Get adapter by name
   */
  /**
   * The adapter whose files are recorded as `format` (its `formats`).
   *
   * @param format - A fact format.
   * @returns The adapter, or null when no registered adapter records that format.
   */
  getAdapterForFormat(format: string): LanguageAdapter | null {
    for (const adapter of this.adapters.values()) {
      if (adapter.formats?.some((f) => f === format)) return adapter;
    }
    return null;
  }

  /**
   * The adapter registered under `name`.
   *
   * @param name - The adapter's name (`typescript`, `go`, …).
   * @returns The adapter, or null when none is registered under that name.
   */
  getAdapter(name: string): LanguageAdapter | null {
    return this.adapters.get(name) || null;
  }
  
  /**
   * Get adapter for a file based on its extension
    * @param filePath
    * @returns
   */
  getAdapterForFile(filePath: string): LanguageAdapter | null {
    const ext = path.extname(filePath).toLowerCase();
    const adapter = this.extensionMap.get(ext);
    
    // Double-check with adapter's supportsFile method
    if (adapter && adapter.supportsFile(filePath)) {
      return adapter;
    }
    
    // Fallback: try all adapters
    for (const adapter of this.adapters.values()) {
      if (adapter.supportsFile(filePath)) {
        return adapter;
      }
    }
    
    return null;
  }
  
  /**
   * Get all registered adapters
   */
  getAllAdapters(): LanguageAdapter[] {
    return Array.from(this.adapters.values());
  }

  /**
   * The registered languages' package ecosystems, each once, in registration order.
   * @returns The ecosystems; empty when no registered adapter declares one.
   */
  getEcosystems(): import('./languageSupportTypes.js').PackageEcosystem[] {
    return [...new Set(this.getAllAdapters().flatMap((adapter) => (adapter.ecosystem ? [adapter.ecosystem] : [])))];
  }
  
  /**
   * Get all supported file extensions
   */
  getSupportedExtensions(): string[] {
    return Array.from(this.extensionMap.keys());
  }
  
  /**
   * Clear all registered adapters
   */
  clear(): void {
    this.adapters.clear();
    this.extensionMap.clear();
  }
}