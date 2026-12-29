/**
 * Whitelist types for managing allowed dependencies and instantiations
 */

/**
 * Kind of allowed name a legacy whitelist entry records (platform API,
 * framework class, project dependency, shared library or Node builtin). No
 * check reads whitelists any more; the stored rows stay readable via
 * `WhitelistIndex`.
 */
export enum WhitelistType {
  PlatformAPI = 'platform-api',      // Browser/Node.js built-in APIs
  FrameworkClass = 'framework-class', // Framework classes meant to be instantiated
  ProjectDependency = 'project-dep',  // Project-specific dependencies
  SharedLibrary = 'shared-library',   // Common libraries (detected or manual)
  NodeBuiltin = 'node-builtin'       // Node.js built-in modules
}

/**
 * Review state of a legacy whitelist entry (active, pending confirmation,
 * rejected or disabled); a filter for `WhitelistIndex.getWhitelist`.
 */
export enum WhitelistStatus {
  Active = 'active',
  Pending = 'pending',      // Awaiting LLM confirmation
  Rejected = 'rejected',    // LLM rejected this suggestion
  Disabled = 'disabled'     // Temporarily disabled
}

/**
 * One row of the legacy `whitelist` table: an allowed class name or import
 * path with its kind, status, provenance and optional package metadata.
 * Returned by `WhitelistIndex.getWhitelist`; no check reads it.
 */
export interface WhitelistEntry {
  id?: string;
  name: string;                    // Class name or import path
  type: WhitelistType;
  status: WhitelistStatus;
  category?: string;               // Sub-category (e.g., 'dom', 'http', 'database')
  description?: string;            // Why this is whitelisted
  patterns?: string[];             // Regex patterns to match variations
  addedBy: 'system' | 'user' | 'auto-detect' | 'llm';
  addedAt: Date;
  updatedAt?: Date;
  metadata?: {
    packageName?: string;          // From package.json
    packageVersion?: string;       // Version constraint
    frequency?: number;            // How often it appears in codebase
    lastSeen?: Date;              // Last time it was encountered
    suggestedBy?: string;         // Which analyzer suggested this
    confidence?: number;          // Confidence score for auto-detected entries
  };
}

