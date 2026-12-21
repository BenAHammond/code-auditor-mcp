/**
 * Cross-Language Types for Enhanced Multi-Language Code Analysis
 * Extends the existing types to support polyglot projects
 */

import { FunctionMetadata, ComponentMetadata, EnhancedFunctionMetadata } from '../types.js';

export type { CrossLanguageEntity, ParameterInfo, CrossReference, APIContract, TypeSchema, ErrorSchema, AuthenticationSpec, RateLimitSpec, JSDocInfo, DependencyGraph, DependencyNode, DependencyEdge, DependencyCycle, DependencyMetrics } from '../facts/crossLanguage.js';
import type { CrossLanguageEntity, ParameterInfo, CrossReference, APIContract, TypeSchema, ErrorSchema, AuthenticationSpec, RateLimitSpec, JSDocInfo, DependencyGraph, DependencyNode, DependencyEdge, DependencyCycle, DependencyMetrics } from '../facts/crossLanguage.js';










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

/**
 * Enhanced database document types
 */
export interface CrossLanguageEntityDocument extends CrossLanguageEntity {
  $loki?: number;
  meta?: any;
}

export interface CrossReferenceDocument extends CrossReference {
  $loki?: number;
  meta?: any;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface APIContractDocument extends APIContract {
  $loki?: number;
  meta?: any;
  entityId: string;                      // Associated entity ID
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * Migration utilities for existing data
 */
export interface MigrationOptions {
  preserveExisting: boolean;             // Keep existing single-language data
  enhanceMetadata: boolean;              // Add cross-language metadata
  buildReferences: boolean;              // Build cross-references
  validateContracts: boolean;            // Validate API contracts
}

/**
 * Compatibility adapters for existing types
 */
export interface CompatibilityAdapter {
  // Convert existing FunctionMetadata to CrossLanguageEntity
  convertFunction(func: FunctionMetadata): CrossLanguageEntity;
  
  // Convert existing ComponentMetadata to CrossLanguageEntity
  convertComponent(comp: ComponentMetadata): CrossLanguageEntity;
  
  // Convert CrossLanguageEntity back to FunctionMetadata (for backward compatibility)
  toFunctionMetadata(entity: CrossLanguageEntity): FunctionMetadata;
  
  // Convert CrossLanguageEntity back to ComponentMetadata (for backward compatibility)
  toComponentMetadata(entity: CrossLanguageEntity): ComponentMetadata;
}

/**
 * Search and indexing types
 */
export interface CrossLanguageSearchOptions {
  languages?: string[];                  // Filter by languages
  types?: string[];                      // Filter by entity types
  includeReferences?: boolean;           // Include cross-references in results
  includeContracts?: boolean;            // Include API contracts
  confidenceThreshold?: number;          // Minimum confidence for references
}

export interface CrossLanguageSearchResult {
  entity: CrossLanguageEntity;
  score: number;                         // Search relevance score
  matches: string[];                     // Matched fields
  references?: CrossReference[];         // Related cross-references
  contracts?: APIContract[];             // Related API contracts
}

/**
 * Analysis and reporting types
 */
export interface CrossLanguageAnalysisResult {
  totalEntities: number;
  entitiesByLanguage: Record<string, number>;
  entitiesByType: Record<string, number>;
  crossReferences: number;
  apiContracts: number;
  orphanedEntities: string[];            // Entities with no references
  complexities: Record<string, number>;  // Average complexity by language
  coverage: Record<string, number>;      // Test coverage by language
}





