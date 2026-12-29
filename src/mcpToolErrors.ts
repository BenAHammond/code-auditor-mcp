/**
 * Rich errors and MCP tool error payloads so clients can show actionable messages
 * (missing paths, storage permissions, errno hints).
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { discoverProjectRoot } from './dataPaths.js';
import { configErrorFailure } from './configErrorGate.js';

/** Error with structured `context` for MCP JSON responses */
export class ContextualError extends Error {
  /**
   * Creates a contextual error carrying structured context for MCP responses.
   * @param message - The human-readable error message.
   * @param context - Structured context to surface to the client.
   * @param cause - Optional underlying error.
   */
  constructor(
    message: string,
    public readonly context: Record<string, unknown>,
    cause?: Error
  ) {
    super(message, cause ? { cause } : undefined);
    this.name = 'ContextualError';
  }
}

/**
 * Extract the errno-style `code` string from an error-like value.
 * @param err - The error to inspect.
 * @returns The code string, or undefined when absent.
 */
export function getErrnoCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const c = (err as NodeJS.ErrnoException).code;
    return typeof c === 'string' ? c : undefined;
  }
  return undefined;
}

/** What an audit call's `path` asks for: the project to run in and, for a file, that file alone. */
export interface AuditTarget {
  /** The path as resolved. */
  readonly auditPath: string;
  /** The directory the audit runs in: the path itself, or for a file the project root above it
   *  (its nearest git root, package.json or go.mod directory), whose `.codeauditor.json` applies. */
  readonly projectRoot: string;
  /** For a file, the file: the audit reads only it. */
  readonly includePaths?: string[];
}

/**
 * Resolve an audit call's `path` (the working directory when none) to what the audit runs on. A
 * file audits that file alone from its project's root, so the project's config applies; it is
 * never taken as the project root itself, which would discover no files and report a clean run
 * that analyzed nothing.
 * @param requested - The `path` argument, when given.
 * @returns The audit target.
 * @throws ContextualError when the path does not exist or is neither a file nor a directory.
 */
export async function resolveAuditTarget(requested: string | undefined): Promise<AuditTarget> {
  const auditPath = path.resolve(requested || process.cwd());
  const { isFile } = await assertAuditPathExists(auditPath);
  if (!isFile) return { auditPath, projectRoot: auditPath };
  // The project root is a real path (discoverProjectRoot resolves links): name the file the same
  // way, or a symlinked spelling (macOS /tmp for /private/tmp) matches no file under it. A file that
  // is itself a link is audited as the file it names, in that file's project: discovery never yields
  // the link's own path, so naming it audited nothing.
  const file = await fs.realpath(auditPath);
  return { auditPath, projectRoot: discoverProjectRoot(path.dirname(file)), includePaths: [file] };
}

/**
 * Ensure audit `path` exists and is a file or directory; otherwise throw ContextualError.
 * @param auditPath - The path to validate.
 * @returns Whether the path is a file (vs a directory).
 */
export async function assertAuditPathExists(auditPath: string): Promise<{ isFile: boolean }> {
  try {
    const st = await fs.stat(auditPath);
    if (!st.isFile() && !st.isDirectory()) {
      throw new ContextualError(`Path is not a file or directory: ${auditPath}`, {
        auditPath,
      });
    }
    return { isFile: st.isFile() };
  } catch (e: unknown) {
    if (e instanceof ContextualError) throw e;
    const code = getErrnoCode(e);
    if (code === 'ENOENT') {
      throw new ContextualError(`Audit path does not exist: ${auditPath}`, {
        auditPath,
        resolvedPath: auditPath,
        errnoCode: code,
        hint:
          'Use an absolute path, or verify cwd — MCP servers often run with a different working directory than your editor project root.',
      }, e instanceof Error ? e : undefined);
    }
    if (code === 'EACCES' || code === 'EPERM') {
      throw new ContextualError(`Permission denied when accessing audit path: ${auditPath}`, {
        auditPath,
        errnoCode: code,
      }, e instanceof Error ? e : undefined);
    }
    throw new ContextualError(
      `Cannot access audit path: ${auditPath} (${e instanceof Error ? e.message : String(e)})`,
      {
        auditPath,
        ...(code && { errnoCode: code }),
      },
      e instanceof Error ? e : undefined
    );
  }
}

/**
 * Shape returned as JSON in MCP CallTool error content.
 * @param tool - The tool name to attribute the error to.
 * @param error - The error to format.
 * @returns The JSON-safe error payload.
 */
export function formatMcpToolErrorPayload(tool: string, error: unknown): Record<string, unknown> {
  const base: Record<string, unknown> = { tool };
  if (error instanceof ContextualError) {
    return {
      ...base,
      error: error.message,
      context: error.context,
    };
  }
  if (error instanceof Error) {
    const e = error as Error & { code?: string };
    return {
      ...base,
      error: error.message,
      ...(typeof e.code === 'string' && e.code.length > 0 && { code: e.code }),
    };
  }
  return { ...base, error: String(error) };
}

/**
 * Refuse an audit that did not run: the pipeline threw, or the project's
 * `.codeauditor.json` is invalid. Its findings are partial or none, so reporting
 * them (`success`, a health score) would read a broken run as a clean one; the
 * CLI exits 1 for both. Throws a tool error naming the cause.
 * @param diagnostics - The audit's `metadata.diagnostics`.
 */
export function assertAuditRan(diagnostics: ReadonlyArray<{ kind?: string; message?: string }> | undefined): void {
  const pipeline = (diagnostics ?? []).find((d) => d.kind === 'pipeline-error');
  if (pipeline) {
    throw new ContextualError(`The audit pipeline failed, so no complete result exists: ${pipeline.message ?? '(no message)'}`, { kind: 'pipeline-error' });
  }
  const badConfig = configErrorFailure(diagnostics ?? []);
  if (badConfig) throw new ContextualError(badConfig.message, { kind: 'config-error' });
}
