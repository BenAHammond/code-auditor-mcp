#!/usr/bin/env node
/**
 * Cursor hook adapter — `code-audit cursor-hook`.
 *
 * Reads Cursor's postToolUse stdin JSON (native or Claude Code compat) and
 * runs a scoped audit on edited files. Blocks edits with critical violations.
 *
 * Phase 0 verification (2026-07-20):
 *   - Source: cursor.com/docs/hooks + cursor.com/docs/reference/third-party-hooks
 *   - postToolUse with Write matcher IS BLOCKING: exit 2 blocks the action
 *   - additional_context is injected into the conversation after the tool result
 *   - afterFileEdit EXISTS but is observation-only ("No output fields defined")
 *   - Cursor natively reads .claude/settings.json hooks (PostToolUse→postToolUse)
 *   - Tool name mapping: Edit→Write, Bash→Shell
 *   - Dual response format support: both Claude nested format and Cursor flat format
 *
 * Input formats (both accepted):
 *   Cursor native: { tool_name, tool_input, tool_output, tool_use_id, cwd, ... }
 *   Claude Code compat: { tool_name, tool_input, tool_output, session_id, cwd, ... }
 *   (CLAUDE_PROJECT_DIR env var set in Claude Code compat mode)
 *
 * Exit codes:
 *   0 — no critical violations found
 *   2 — violations found (blocks the action, additional_context injected)
 *   1 — internal error (adapter crash, not violation-related)
 */

import { readStdin, runHookAudit, type HookAuditOutput } from './core.js';
import type { Severity } from '../types.js';
import chalk from 'chalk';

/**
 * The post-tool-use event payload Cursor sends the hook on stdin, accepting both Cursor's
 * snake_case fields and Claude Code-style camelCase ones.
 */
export interface CursorPostToolUse {
  // Cursor native (camelCase)
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_output?: unknown;
  tool_use_id?: string;
  // Claude Code compat (PascalCase) — Cursor maps to camelCase but also may pass raw
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolOutput?: unknown;
  session_id?: string;
  transcript_path?: string;
  // Common
  cwd?: string;
}

/**
 * What the Cursor hook returns to its caller: the process exit code and the stdout and
 * stderr text to emit.
 */
export interface CursorHookResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Detect whether this is a Write/Edit tool invocation we should audit.
 * @param event - The postToolUse event to inspect.
 * @returns True when the tool name is Write or Edit.
 */
export function isWriteOrEdit(event: CursorPostToolUse): boolean {
  const toolName = (event.tool_name || event.toolName || '').toLowerCase();
  // Cursor native: "Write" (camelCase mapped). Claude Code compat: "Edit".
  // Also accept "edit", "write" for robustness.
  return toolName === 'write' || toolName === 'edit';
}

/**
 * Extract the edited file path from tool_input.
 * Cursor Write: tool_input.file_path
 * Claude Code Edit: tool_input.file_path
 * @param event - The postToolUse event to inspect.
 * @returns The edited file path, or null when none is present.
 */
export function extractFilePath(event: CursorPostToolUse): string | null {
  const input = event.tool_input || event.toolInput;
  if (!input) return null;

  const filePath = input.file_path as string | undefined;
  if (filePath && typeof filePath === 'string') return filePath;

  return null;
}

/**
 * Build the additional_context string for violations.
 * @param output - The hook audit output to format.
 * @returns The context string and whether the edit should be blocked.
 */
export function formatViolationContext(output: HookAuditOutput): {
  context: string;
  isBlocking: boolean;
} {
  const hasViolations = output.violations.length > 0;
  const diagnostics = output.diagnostics ?? [];

  if (!hasViolations && diagnostics.length === 0) {
    return { context: '', isBlocking: false };
  }

  // Every finding is a defect — severity is urgency (how fast to act), not
  // permission (whether to block). Order worst-first so the agent fixes in
  // urgency order; the queue is a ranking, not a gate.
  const order: Severity[] = ['critical', 'severe', 'high'];
  const ranked = [...output.violations].sort(
    (a, b) => order.indexOf(a.severity) - order.indexOf(b.severity)
  );

  const lines: string[] = [];
  if (hasViolations) {
    lines.push(
      `🚨 **Code Auditor found ${output.violations.length} violation(s)**`,
      '',
      ...ranked.map((v) =>
        `- **[${v.severity}] ${v.file}${v.line ? `:${v.line}` : ''}** — ${v.message}` +
        (v.suggestion ? `\n  Suggestion: ${v.suggestion}` : '')
      ),
      '',
      'Fix the violations above and retry. The edit has been blocked.'
    );
  }

  // Coverage gaps are non-blocking: the agent sees "the analyzer couldn't fully
  // see this" without the edit being gated on it. Always appended, even on a
  // clean run with diagnostics.
  if (diagnostics.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(
      `🔍 **Coverage gaps** (${diagnostics.length} — the analyzer could not fully resolve these; not defects)`,
      '',
      ...diagnostics.map((d) =>
        `- ${d.file ?? '(unknown)'}${d.line ? `:${d.line}` : ''} [${d.kind}] — ${d.message}`
      )
    );
  }

  return { context: lines.join('\n'), isBlocking: hasViolations };
}

/**
 * Process a Cursor postToolUse event and return the hook result.
 * Extracted from main() for testability — tests inject a mock audit function.
 * @param rawStdin - The raw JSON stdin payload from Cursor.
 * @param auditFn - The audit function to run over the edited file.
 * @returns The hook result with exit code, stdout, and stderr.
 */
export async function processCursorEvent(
  rawStdin: string,
  auditFn: (filePaths: string[], projectRoot: string) => Promise<HookAuditOutput> = async (filePaths, projectRoot) =>
    runHookAudit({ filePaths, projectRoot })
): Promise<CursorHookResult> {
  const result: CursorHookResult = { exitCode: 0, stdout: '', stderr: '' };

  if (!rawStdin) {
    return result;
  }

  let event: CursorPostToolUse;
  try {
    event = JSON.parse(rawStdin);
  } catch (err) {
    result.stderr = chalk.red(
      `[code-auditor cursor-hook] Failed to parse stdin JSON: ${err instanceof Error ? err.message : String(err)}`
    );
    // Degrade gracefully — never wedge the agent on parse errors
    return result;
  }

  // Guard: only audit Write/Edit tool calls
  if (!isWriteOrEdit(event)) {
    return result;
  }

  const filePath = extractFilePath(event);
  if (!filePath) {
    return result;
  }

  // Determine project root:
  // 1. cwd from the event (native Cursor)
  // 2. CLAUDE_PROJECT_DIR env var (Claude Code compat mode)
  // 3. process.cwd() fallback
  const projectRoot =
    (event.cwd && event.cwd.trim()) ||
    process.env.CLAUDE_PROJECT_DIR ||
    process.cwd();

  try {
    const output = await auditFn([filePath], projectRoot);

    const { context, isBlocking } = formatViolationContext(output);

    if (context) {
      const response = { additional_context: context };
      result.stdout = JSON.stringify(response) + '\n';
      if (isBlocking) {
        result.exitCode = 2;
      }
    }
  } catch (error) {
    result.stderr = chalk.red(
      `[code-auditor cursor-hook] Error: ${error instanceof Error ? error.message : String(error)}`
    );
    // Internal error — never wedge the agent loop
  }

  return result;
}

/**
 * CLI entry point — reads stdin, processes, writes result, exits.
 * Exported so the CLI can call it explicitly after importing.
 * @returns A promise that resolves after the hook output is written.
 */
export async function main(): Promise<void> {
  const raw = await readStdin();
  const result = await processCursorEvent(raw);

  if (result.stderr) {
    console.error(result.stderr);
  }
  if (result.stdout) {
    process.stdout.write(result.stdout);
  }
  process.exit(result.exitCode);
}

