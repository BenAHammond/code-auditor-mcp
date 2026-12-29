/**
 * Plain facts about entities (functions, classes, components) across languages, the references between them, and the dependency graph built from them. Readers produce the entities; src/core builds and judges the graph.
 */

/**
 * Core cross-language entity that can represent functions, classes, interfaces, etc.
 * across multiple programming languages
 */
export interface CrossLanguageEntity {
  // Core identification
  id: string;                             // Unique identifier across all languages
  name: string;                           // Entity name
  language: string;                       // Programming language
  file: string;                           // File path
  type: 'function' | 'class' | 'interface' | 'struct' | 'module' | 'component' | 'service' | 'endpoint';
  
  // Position information
  startLine?: number;
  endLine?: number;
  lineNumber?: number; // For compatibility with existing types
  
  // Language-specific metadata
  signature: string;                      // Full signature/declaration
  parameters: ParameterInfo[];            // Function/method parameters
  returnType?: string;                    // Return type if applicable
  visibility?: 'public' | 'private' | 'protected' | 'internal' | 'package';
  
  // Cross-language references
  calls: CrossReference[];               // What this entity calls
  calledBy: CrossReference[];            // What calls this entity
  implements?: string[];                 // Interfaces/contracts it implements
  implementedBy?: string[];              // Implementations of this interface
  extends?: string;                      // Parent class/interface
  extendedBy?: string[];                 // Child classes/interfaces
  
  // API contract information (for services/endpoints)
  apiEndpoint?: string;                  // REST/GraphQL endpoint
  apiMethod?: string;                    // HTTP method (GET, POST, etc.)
  apiContract?: APIContract;             // Expected request/response schema
  
  // Documentation and analysis
  purpose: string;                       // What this entity does
  context: string;                       // Context information
  jsDoc?: JSDocInfo;                     // Documentation
  
  // Search optimization
  searchTokens: string[];                // Tokenized for search
  importPath?: string;                   // How to import/reference this entity
  
  // Quality metrics
  complexity?: number;                   // Cyclomatic complexity
  testCoverage?: number;                 // Code coverage percentage
  
  // Metadata
  metadata?: Record<string, unknown>;    // Language-specific extra data
}

/**
 * Enhanced parameter information for cross-language support
 */
export interface ParameterInfo {
  name: string;
  type?: string;                         // Type annotation
  description?: string;                  // Documentation
  optional?: boolean;                    // Is parameter optional
  defaultValue?: string;                 // Default value if any
  constraints?: string[];                // Type constraints/generics
  isVariadic?: boolean;                  // Is this a variadic parameter (...args)
  language: string;                      // Language this parameter belongs to
}

/**
 * Cross-language reference between entities
 */
export interface CrossReference {
  sourceId: string;                      // Source entity ID
  targetId: string;                      // Target entity ID
  type: 'calls' | 'implements' | 'extends' | 'imports' | 'api-call' | 'grpc-call' | 'graphql-query';
  sourceLanguage: string;                // Language of source entity
  targetLanguage: string;                // Language of target entity
  confidence: number;                    // 0-1, confidence in this reference
  protocol?: 'http' | 'grpc' | 'graphql' | 'direct' | 'websocket';
  metadata?: {
    endpoint?: string;                   // API endpoint
    method?: string;                     // HTTP method or RPC method
    schema?: unknown;                    // Request/response schema
    line?: number;                       // Line where reference occurs
    column?: number;                     // Column where reference occurs
  };
}

/**
 * API contract definition for service interfaces
 */
export interface APIContract {
  version?: string;                      // API version
  request?: TypeSchema;                  // Request schema
  response?: TypeSchema;                 // Response schema
  errors?: ErrorSchema[];                // Possible error responses
  authentication?: AuthenticationSpec;   // Auth requirements
  rateLimit?: RateLimitSpec;            // Rate limiting info
  deprecated?: boolean;                  // Is this API deprecated
  deprecationDate?: string;              // When it will be removed (ISO 8601 date)
  migration?: string;                    // Migration guide
}

/**
 * Type schema for API contracts
 */
export interface TypeSchema {
  type: string;                          // Base type (object, array, string, etc.)
  properties?: Record<string, TypeSchema>; // Object properties
  items?: TypeSchema;                    // Array item type
  required?: string[];                   // Required properties
  description?: string;                  // Schema description
  example?: unknown;                     // Example value
  constraints?: {
    minLength?: number;
    maxLength?: number;
    pattern?: string;
    minimum?: number;
    maximum?: number;
  };
}

/**
 * Error schema for API contracts
 */
export interface ErrorSchema {
  code: string | number;                 // Error code
  message: string;                       // Error message template
  description?: string;                  // Detailed description
  schema?: TypeSchema;                   // Error response schema
  httpStatus?: number;                   // HTTP status code
}

/**
 * Authentication specification
 */
export interface AuthenticationSpec {
  type: 'bearer' | 'basic' | 'apikey' | 'oauth2' | 'custom';
  description?: string;                  // Auth description
  scopes?: string[];                     // Required scopes
  header?: string;                       // Header name for auth
}

/**
 * Rate limiting specification
 */
export interface RateLimitSpec {
  requests: number;                      // Number of requests
  window: string;                        // Time window (e.g., "1h", "1m")
  burst?: number;                        // Burst allowance
}

/**
 * Enhanced JSDoc information
 */
export interface JSDocInfo {
  description?: string;                  // Main description
  examples?: string[];                   // Code examples
  tags?: Record<string, string[]>;       // JSDoc tags
  params?: Record<string, string>;       // Parameter descriptions
  returns?: string;                      // Return value description
  throws?: string[];                     // Possible exceptions
  since?: string;                        // Version introduced
  deprecated?: string;                   // Deprecation info
  see?: string[];                        // See also references
}

/**
 * A cross-language dependency graph: its nodes, edges, detected cycles and
 * summary metrics. Built by `DependencyGraphBuilder` and read by its coupling,
 * orphan and health-score checks.
 */
export interface DependencyGraph {
  nodes: DependencyNode[];
  edges: DependencyEdge[];
  cycles: DependencyCycle[];             // Detected circular dependencies
  metrics: DependencyMetrics;
}

/**
 * One symbol (function, class, method, etc.) in a `DependencyGraph`, with the
 * flags the orphan check uses to tell when no in-repo caller is expected.
 */
export interface DependencyNode {
  id: string;
  name: string;
  language: string;
  type: string;
  file: string;
  weight?: number;                       // Node importance
  cluster?: string;                      // Logical grouping
  exported?: boolean;                    // Public/exported — called from outside the graph
  isMethod?: boolean;                    // method_definition — dispatched via `this.`/receiver, invisible to the name-only call graph
  isNested?: boolean;                    // lexically scoped inside another function — a flat call graph cannot model its use
  runtimeEntry?: boolean;                // the language's runtime calls it (reader-marked), so no in-repo caller is expected
  declaredUnused?: boolean;              // the source suppresses its language's unused-symbol lint on it (reader-marked)
}

/**
 * A directed dependency from one `DependencyGraph` node to another (by id),
 * with its kind and optional strength.
 */
export interface DependencyEdge {
  from: string;
  to: string;
  type: string;
  weight?: number;                       // Edge strength
  protocol?: string;
}

/**
 * A circular dependency found in a `DependencyGraph`: the ids of the nodes in
 * the cycle, its severity, and an optional hint on how to break it.
 */
export interface DependencyCycle {
  nodes: string[];                       // IDs of nodes in cycle
  severity: 'critical' | 'severe' | 'high'; // Cycle severity
  suggestion?: string;                   // How to break the cycle
}

/**
 * Summary numbers for a `DependencyGraph`: node, edge and cycle counts,
 * average and max depth, and the number of strongly connected components.
 */
export interface DependencyMetrics {
  totalNodes: number;
  totalEdges: number;
  cycleCount: number;
  averageDepth: number;
  maxDepth: number;
  stronglyConnectedComponents: number;
}
