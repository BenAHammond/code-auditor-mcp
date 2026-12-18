/**
 * Claude Code Configuration Generator
 * Generates MCP configuration for Claude Code.
 *
 * Updated 2026-07-19 (Spec-16 R5.3):
 *   Updated for Claude Code (not Claude Desktop). Uses standard stdio MCP
 *   transport with npx. Claude Code supports MCP via .mcp.json in the project
 *   root or ~/.claude/.mcp.json globally.
 *   Skills: .claude/skills/ (installed via code-audit install --agent claude).
 *   Hooks: blocking (PostToolUse, exit 2 replaces tool result with feedback).
 */

import { SpecConfigGenerator, type ToolSpec } from './BaseConfigGenerator.js';

/** Claude Code's config file, setup instructions and auth requirement. */
const CLAUDE_TOOL: ToolSpec = {
  toolName: 'Claude Code',
  filename: '.mcp.json',
  requiresAuth: false,
  instructions: `
Claude Code MCP Configuration Instructions:

1. Place this file at .mcp.json in your project root
   (or merge into ~/.claude/.mcp.json for global access)
2. Restart Claude Code or run /mcp to reload
3. The code-auditor MCP tools will be available in Claude Code sessions

Skill install (separate step):
  code-audit install --agent claude --scope project

Hook wiring (separate step):
  code-audit install --agent claude --hooks

Note: Claude Code has full blocking hooks via PostToolUse (exit 2 replaces
tool result with violation feedback). This is the most complete integration.
`,
};

/** MCP config generator for Claude Code. */
export class ClaudeConfigGenerator extends SpecConfigGenerator {
  /** @param serverUrl - The MCP server URL the generated config should reference. */
  constructor(serverUrl?: string) {
    super(CLAUDE_TOOL, serverUrl);
  }
}
