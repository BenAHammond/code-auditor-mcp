/**
 * Cross-Language Types for Enhanced Multi-Language Code Analysis
 * Extends the existing types to support polyglot projects
 */

import type { CrossLanguageEntity, CrossReference, APIContract } from '../facts/crossLanguage.js';










/**
 * Language adapter interface for extracting entities
 */
export interface LanguageAdapter {
  language: string;
  extensions: string[];
  
  // Extract entities from source code
  extractEntities(filePath: string, content: string): Promise<CrossLanguageEntity[]>;
  
  // Parse and analyze a single file
  parseFile(filePath: string): Promise<{
    entities: CrossLanguageEntity[];
    dependencies: string[];
    exports: string[];
    imports: string[];
  }>;
  
  // Detect cross-references within the language
  detectReferences(entities: CrossLanguageEntity[]): Promise<CrossReference[]>;
  
  // Validate API contracts (if applicable)
  validateAPIContract?(entity: CrossLanguageEntity): Promise<APIContract | null>;
}

