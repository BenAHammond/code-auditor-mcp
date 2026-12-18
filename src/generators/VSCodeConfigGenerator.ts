/**
 * VS Code MCP Configuration Generator
 * Generates MCP configuration for VS Code (standalone, without Copilot).
 *
 * Updated 2026-07-19 (Spec-16 R5.3):
 *   Standardized to npx-based stdio MCP transport. Uses the standard
 *   mcpServers object format.
 *   Skills: agents-standard, installed via code-audit install --agent agents.
 *
 * ✅ VERIFIED (2026-07-20):
 *   .vscode/mcp.json confirmed against code.visualstudio.com/docs/agents/reference/mcp-configuration.
 *   Also confirmed via VS Code command "MCP: Open Workspace Folder MCP Configuration".
 */

import { SpecConfigGenerator, type ToolSpec } from './BaseConfigGenerator.js';

/** VS Code MCP's config file, setup instructions and auth requirement. */
const VSCODE_TOOL: ToolSpec = {
  toolName: 'VS Code MCP',
  filename: '.vscode/mcp.json',
  requiresAuth: false,
  instructions: `
VS Code MCP Configuration Instructions:

1. Install the "MCP" extension for VS Code
2. Place this file at .vscode/mcp.json in your project root
3. Reload VS Code window
4. The code-auditor MCP tools will be available

Skill install (separate step):
  code-audit install --agent agents --scope project

Note: VS Code/Copilot has no edit hooks. Use MCP tools interactively for
auditing. For blocking hooks, use Claude Code or Codex.
`,
};

/** MCP config generator for VS Code MCP. */
export class VSCodeConfigGenerator extends SpecConfigGenerator {
  /** @param serverUrl - The MCP server URL the generated config should reference. */
  constructor(serverUrl?: string) {
    super(VSCODE_TOOL, serverUrl);
  }
}
