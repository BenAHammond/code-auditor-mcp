/**
 * Persistent project tasks stored in LokiJS.
 * Survives clearIndex (same DB file; clearIndex clears analysis-derived collections only).
 */

/**
 * Workflow state of a persistent project task. `completeProjectTask` moves a
 * task to `done` only once its subtasks and dependencies are done.
 */
export type ProjectTaskStatus =
  | 'pending'
  | 'in_progress'
  | 'blocked'
  | 'done'
  | 'cancelled';

/** Priority level a project task may carry; used as a list filter. */
export type ProjectTaskPriority = 'low' | 'medium' | 'high';
/**
 * How deleting a project task treats its subtasks: `reject` refuses when it
 * has children, `detach` reparents them to top level, `cascade` deletes them
 * too. Passed to `deleteProjectTask`.
 */
export type ProjectTaskDeleteMode = 'reject' | 'detach' | 'cascade';

/** Who created or last logically "owns" the task row */
export type ProjectTaskSource = 'manual' | 'audit' | 'mcp';

/** Stored document (may include Loki fields) */
export interface ProjectTaskDocument {
  taskId: string;
  projectPath: string;
  title: string;
  description?: string;
  status: ProjectTaskStatus;
  priority?: ProjectTaskPriority;
  labels?: string[];
  /** Free-form: related URLs, extra notes beyond structured fields */
  metadata?: Record<string, unknown>;
  parentTaskId?: string | null;
  /** Default applied in API layer when missing (legacy rows). */
  source?: ProjectTaskSource;
  /** Task IDs that block this one (dependency / waiting-on). */
  blockedBy?: string[];
  /** ISO 8601 datetime; optional scheduling */
  dueAt?: string | null;
  /** Lower sorts earlier within the same list (default 0). */
  sortOrder?: number;
  /** Repo file paths tied to the task */
  relatedFiles?: string[];
  /** Symbols (function/class/component names) for cross-linking with the index */
  relatedSymbols?: string[];
  /** Stable violation fingerprint for deduplication (from audit→tasks bridge) */
  fingerprint?: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt?: string | null;
  $loki?: number;
  meta?: unknown;
}

/** API-facing task (no Loki internals); defaults applied for legacy stored rows */
export type ProjectTask = Omit<ProjectTaskDocument, '$loki' | 'meta'> & {
  source: ProjectTaskSource;
  sortOrder: number;
  blockedBy: string[];
  relatedFiles: string[];
  relatedSymbols: string[];
};

/**
 * Fields accepted when creating a project task through `createProjectTask`;
 * only the project path and title are required, and the rest fall back to
 * defaults.
 */
export interface CreateProjectTaskInput {
  projectPath: string;
  title: string;
  description?: string;
  status?: ProjectTaskStatus;
  priority?: ProjectTaskPriority;
  labels?: string[];
  metadata?: Record<string, unknown>;
  parentTaskId?: string | null;
  source?: ProjectTaskSource;
  blockedBy?: string[];
  dueAt?: string | null;
  sortOrder?: number;
  relatedFiles?: string[];
  relatedSymbols?: string[];
  /** Stable violation fingerprint for deduplication */
  fingerprint?: string | null;
}

/**
 * One node of the task tree returned by `listProjectTasksTree`: the task, its
 * depth and parent, and counts of its children, descendants and open
 * descendants.
 */
export interface ListProjectTasksTreeNode {
  task: ProjectTask;
  depth: number;
  parentTaskId: string | null;
  childCount: number;
  descendantCount: number;
  openDescendantCount: number;
}

/**
 * Result of `completeProjectTask`: the task now marked done, plus the open
 * dependency and subtask IDs checked (completion throws instead when either
 * list is non-empty).
 */
export interface CompleteProjectTaskResult {
  task: ProjectTask;
  blockedByOpenDependencyTaskIds: string[];
  blockedByOpenSubtaskIds: string[];
}

/**
 * Filters and limit for listing project tasks: status, source, priority,
 * label, parent, blocking task, text query, and the overdue-only and
 * actionable-only switches.
 */
export interface ListProjectTasksOptions {
  status?: ProjectTaskStatus;
  source?: ProjectTaskSource;
  priority?: ProjectTaskPriority;
  label?: string;
  parentTaskId?: string | null;
  hasChildren?: boolean;
  blockedByTaskId?: string;
  query?: string;
  overdueOnly?: boolean;
  actionableOnly?: boolean;
  limit?: number;
}

/**
 * The project task fields an update may change; every field is optional and
 * identity and timestamp fields are excluded.
 */
export type UpdateProjectTaskPatch = Partial<
  Pick<
    ProjectTaskDocument,
    | 'title'
    | 'description'
    | 'status'
    | 'priority'
    | 'labels'
    | 'metadata'
    | 'parentTaskId'
    | 'source'
    | 'blockedBy'
    | 'dueAt'
    | 'sortOrder'
    | 'relatedFiles'
    | 'relatedSymbols'
  >
>;
