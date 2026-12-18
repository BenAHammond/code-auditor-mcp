/**
 * GitHub Copilot / VS Code Configuration Generator
 * Generates MCP configuration for GitHub Copilot in VS Code.
 *
 * Updated 2026-07-19 (Spec-16 R5.3):
 *   Copilot now supports native MCP via VS Code. Replaced fictional
 *   /api/copilot/* endpoints with standard stdio MCP transport.
 *   Skills: agents-standard (.agents/skills/), installed via code-audit install.
 *   Hooks: none.
 *
 * ✅ VERIFIED (2026-07-20):
 *   .vscode/mcp.json confirmed against code.visualstudio.com/docs/agents/reference/mcp-configuration.
 *   Both workspace (.vscode/mcp.json) and user profile mcp.json are supported.
 */

import { SpecConfigGenerator, type ToolSpec } from './BaseConfigGenerator.js';

/** GitHub Copilot / VS Code's config file, setup instructions and auth requirement. */
const COPILOT_TOOL: ToolSpec = {
  toolName: 'GitHub Copilot / VS Code',
  filename: '.vscode/mcp.json',
  requiresAuth: false,
  instructions: `
GitHub Copilot / VS Code MCP Configuration Instructions:

1. Place this file at .vscode/mcp.json in your project root (or merge into existing)
2. Install the "MCP" extension for VS Code if not already installed
3. Reload VS Code window

Skill install (separate step):
  code-audit install --agent agents --scope project

Note: Copilot/VS Code has no edit hooks. Use MCP tools interactively for
auditing. For blocking hooks, use Claude Code or Codex.
`,
};

/** MCP config generator for GitHub Copilot / VS Code. */
export class CopilotConfigGenerator extends SpecConfigGenerator {
  /** @param serverUrl - The MCP server URL the generated config should reference. */
  constructor(serverUrl?: string) {
    super(COPILOT_TOOL, serverUrl);
  }
}
