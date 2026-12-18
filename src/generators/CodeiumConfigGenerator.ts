/**
 * Codeium / Windsurf Configuration Generator
 * Generates MCP configuration for Codeium/Windsurf.
 *
 * Updated 2026-07-19 (Spec-16 R5.3):
 *   Windsurf now supports native MCP. Replaced fictional /api/codeium/*
 *   endpoints with standard stdio MCP transport.
 *   Skills: agents-standard, installed via code-audit install --agent agents.
 *
 * Fixed 2026-07-20 (Task #17 — generator path audit):
 *   Windsurf (now part of Devin) MCP config is at
 *   ~/.codeium/windsurf/mcp_config.json (NOT .windsurf/mcp.json).
 *   Verified against: docs.devin.ai/desktop/cascade/mcp (2026-07-20).
 */

import { SpecConfigGenerator, type ToolSpec } from './BaseConfigGenerator.js';

/** Codeium/Windsurf's config file, setup instructions and auth requirement. */
const CODEIUM_TOOL: ToolSpec = {
  toolName: 'Codeium/Windsurf',
  filename: '~/.codeium/windsurf/mcp_config.json',
  requiresAuth: false,
  instructions: `
Codeium/Windsurf MCP Configuration Instructions:

1. Place this file at ~/.codeium/windsurf/mcp_config.json
   (create the directory if it doesn't exist: mkdir -p ~/.codeium/windsurf)
2. Restart Windsurf
3. The code-auditor MCP tools will be available

Reference: https://docs.devin.ai/desktop/cascade/mcp

Skill install (separate step):
  code-audit install --agent agents --scope project

Note: Codeium/Windsurf supports SKILL.md via the agents standard.
For blocking hooks, use Claude Code or Codex.
`,
};

/** MCP config generator for Codeium/Windsurf. */
export class CodeiumConfigGenerator extends SpecConfigGenerator {
  /** @param serverUrl - The MCP server URL the generated config should reference. */
  constructor(serverUrl?: string) {
    super(CODEIUM_TOOL, serverUrl);
  }
}
