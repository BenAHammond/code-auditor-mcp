/**
 * A throwaway project on the in-memory overlay, audited in process: the one
 * way the integration suites build a project, run `runAudit()` and read its
 * findings.
 */
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join, relative } from 'path';
import { runAudit } from '../../src/auditRunner.js';
import { allViolations, type AuditResult, type AuditRunnerOptions, type Violation } from '../../src/types.js';

/** Project-relative path → file text. */
export type ProjectFiles = Record<string, string>;

/**
 * Write `files` into a new directory.
 * @param files - The files to write.
 * @param prefix - The directory name's prefix.
 * @returns The directory's real path.
 */
export async function writeProject(files: ProjectFiles, prefix = 'ca-project-'): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await writeFiles(root, files);
  return root;
}

/**
 * Write `files` under an existing directory, creating their parents.
 * @param root - The directory.
 * @param files - The files to write.
 */
export async function writeFiles(root: string, files: ProjectFiles): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), text);
  }
}

/** An audited project: its root, the result, and its findings. */
export interface AuditedProject {
  root: string;
  result: AuditResult;
  /**
   * The findings, with project-relative files.
   * @param rule - Only this rule's findings, when given.
   */
  findings(rule?: string | RegExp): Violation[];
}

/**
 * The result's findings with files made relative to `root`.
 * @param result - The audit result.
 * @param root - The project root.
 * @param rule - Only this rule's findings, when given.
 * @returns The findings.
 */
export function findingsOf(result: AuditResult, root: string, rule?: string | RegExp): Violation[] {
  return allViolations(result)
    .filter((v) => rule === undefined || (typeof rule === 'string' ? v.rule === rule : rule.test(v.rule)))
    .map((v) => ({ ...v, file: v.file.startsWith('/') ? relative(root, v.file) : v.file }));
}

/**
 * Write `files` into a new project, audit all of it, and remove it.
 * @param files - The project's files.
 * @param options - Audit options over the defaults (whole project, no function index).
 * @returns The audited project; its directory is gone by the time this returns.
 */
export async function auditFiles(files: ProjectFiles, options: Partial<AuditRunnerOptions> = {}): Promise<AuditedProject> {
  const root = await writeProject(files);
  try {
    const result = await runAudit({ projectRoot: root, indexFunctions: false, scope: 'all', ...options });
    return { root, result, findings: (rule) => findingsOf(result, root, rule) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
