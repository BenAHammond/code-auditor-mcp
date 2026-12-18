/**
 * Cline Configuration Generator
 * Generates MCP configuration for Cline AI assistant.
 *
 * Updated 2026-07-19 (Spec-16 R5.3):
 *   Standardized to npx-based stdio MCP transport. Cline supports MCP natively.
 *   Skills: agents-standard, installed via code-audit install --agent agents.
 *
 * Fixed 2026-07-20 (Task #17 — generator path audit):
 *   Cline MCP config path is .cline/mcp.json (NOT .cline/mcp-config.json).
 *   For CLI: ~/.cline/mcp.json. For VS Code extension: configured via UI.
 *   Verified against: docs.cline.bot/mcp/mcp-overview (2026-07-20).
 */

import { SpecConfigGenerator, type ToolSpec } from './BaseConfigGenerator.js';

/** Cline's config file, setup instructions and auth requirement. */
const CLINE_TOOL: ToolSpec = {
  toolName: 'Cline',
  filename: '.cline/mcp.json',
  requiresAuth: false,
  instructions: `
Cline MCP Configuration Instructions:

1. Place this file at .cline/mcp.json in your project root
   (User-level: ~/.cline/mcp.json. VS Code extension: use MCP Servers UI)
2. Restart Cline
3. The code-auditor MCP tools will be available

Reference: https://docs.cline.bot/mcp/mcp-overview

Skill install (separate step):
  code-audit install --agent agents --scope project

Note: Cline supports SKILL.md via the agents standard.
For blocking hooks, use Claude Code or Codex.
`,
};

/** MCP config generator for Cline. */
export class ClineConfigGenerator extends SpecConfigGenerator {
  /** @param serverUrl - The MCP server URL the generated config should reference. */
  constructor(serverUrl?: string) {
    super(CLINE_TOOL, serverUrl);
  }
}
