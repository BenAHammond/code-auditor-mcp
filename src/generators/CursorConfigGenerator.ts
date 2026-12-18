/**
 * Cursor Configuration Generator
 * Generates MCP configuration for Cursor AI editor.
 *
 * Updated 2026-07-19 (Spec-16 R5.3):
 *   Cursor now supports native MCP. Replaced fictional /api/cursor/* endpoints
 *   with standard stdio + HTTP MCP transports.
 *   Skills: project-only (.cursor/skills/), installed via code-audit install.
 *   Hooks: advisory (afterFileEdit is fire-and-forget).
 */

import { SpecConfigGenerator, type ToolSpec } from './BaseConfigGenerator.js';

/** Cursor's config file, setup instructions and auth requirement. */
const CURSOR_TOOL: ToolSpec = {
  toolName: 'Cursor',
  filename: '.cursor/mcp.json',
  requiresAuth: false,
  instructions: `
Cursor MCP Configuration Instructions:

1. Place this file at .cursor/mcp.json in your project root
2. Restart Cursor
3. The code-auditor MCP tools will be available

Skill install (separate step):
  code-audit install --agent cursor --scope project

Note: Cursor skills are project-only. The afterFileEdit hook is advisory
(fire-and-forget, cannot block edits retroactively). Use Cursor's MCP
integration for interactive auditing.

For blocking hooks, use Claude Code or Codex.
`,
};

/** MCP config generator for Cursor. */
export class CursorConfigGenerator extends SpecConfigGenerator {
  /** @param serverUrl - The MCP server URL the generated config should reference. */
  constructor(serverUrl?: string) {
    super(CURSOR_TOOL, serverUrl);
  }
}
