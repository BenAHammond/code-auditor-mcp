/**
 * Base Configuration Generator
 * Abstract class for all AI tool config generators
 */

import { DEFAULT_SERVER_URL } from '../constants.js';

/**
 * What a tool config generator produces: the main config file's name and content, any
 * extra files, and setup instructions to show the user.
 */
export interface ConfigOutput {
  filename: string;
  content: string;
  additionalFiles?: AdditionalFile[];
  instructions: string;
}

/**
 * An extra file a config generator writes alongside the main config file.
 */
export interface AdditionalFile {
  filename: string;
  content: string;
}

/**
 * Abstract base class for all AI tool config generators.
 */
export abstract class BaseConfigGenerator {
  protected serverUrl: string;

  /**
   * Create a generator bound to a given MCP server URL.
   * @param serverUrl The MCP server URL the generated config should reference.
   */
  constructor(serverUrl: string = DEFAULT_SERVER_URL) {
    this.serverUrl = serverUrl;
  }

  /**
   * Generate the configuration for the specific tool. The default is the
   * `mcpServers` JSON most tools read; a tool with another shape overrides it.
   * @returns The config file's name, content and setup instructions.
   */
  generateConfig(): ConfigOutput {
    return this.jsonOutput({ mcpServers: { 'code-auditor': this.stdioServer() } });
  }

  /**
   * The stdio launch entry for the code-auditor MCP server.
   * @returns A fresh `{ command, args }` object.
   */
  protected stdioServer(): { command: string; args: string[] } {
    return { command: 'npx', args: ['-y', 'code-auditor-mcp', '--stdio'] };
  }

  /**
   * Wrap a JSON config as this tool's output.
   * @param config - The config object to serialize.
   * @returns The output with this tool's filename and instructions.
   */
  protected jsonOutput(config: object): ConfigOutput {
    return { filename: this.getFilename(), content: this.formatJson(config), instructions: this.getInstructions() };
  }

  /**
   * Get the default filename for this tool's configuration
   */
  abstract getFilename(): string;

  /**
   * Get setup instructions for this tool
   */
  abstract getInstructions(): string;

  /**
   * Format an object as pretty-printed JSON
   */
  protected formatJson(obj: any, indent: number = 2): string {
    return JSON.stringify(obj, null, indent);
  }

  /**
   * Convert a JSON object to YAML format
   */
  protected formatYaml(obj: any, indent: number = 0): string {
    let yaml = '';
    const spaces = ' '.repeat(indent);
    
    for (const [key, value] of Object.entries(obj)) {
      if (value === null || value === undefined) {
        yaml += `${spaces}${key}: null\n`;
      } else if (typeof value === 'object' && !Array.isArray(value)) {
        yaml += `${spaces}${key}:\n${this.formatYaml(value, indent + 2)}`;
      } else if (Array.isArray(value)) {
        yaml += `${spaces}${key}:\n`;
        value.forEach(item => {
          if (typeof item === 'object') {
            yaml += `${spaces}- \n${this.formatYaml(item, indent + 4)}`;
          } else {
            yaml += `${spaces}- ${item}\n`;
          }
        });
      } else if (typeof value === 'string' && value.includes('\n')) {
        // Multi-line string
        yaml += `${spaces}${key}: |\n`;
        value.split('\n').forEach(line => {
          yaml += `${spaces}  ${line}\n`;
        });
      } else {
        yaml += `${spaces}${key}: ${value}\n`;
      }
    }
    
    return yaml;
  }

  /**
   * Get the tool name (for display purposes)
   */
  abstract getToolName(): string;

  /**
   * Check if this tool requires authentication
   */
  requiresAuth(): boolean {
    return true;
  }
}

/** A tool whose config is the default `mcpServers` JSON: only data differs. */
export interface ToolSpec {
  toolName: string;
  filename: string;
  instructions: string;
  requiresAuth: boolean;
}

/** A generator for a tool described entirely by a {@link ToolSpec}. */
export class SpecConfigGenerator extends BaseConfigGenerator {
  /**
   * @param spec - The tool's name, filename, instructions and auth requirement.
   * @param serverUrl - The MCP server URL the generated config should reference.
   */
  constructor(private readonly spec: ToolSpec, serverUrl?: string) {
    super(serverUrl);
  }

  /** @returns The tool's display name. */
  getToolName(): string {
    return this.spec.toolName;
  }

  /** @returns The default config file path. */
  getFilename(): string {
    return this.spec.filename;
  }

  /** @returns The setup instructions. */
  getInstructions(): string {
    return this.spec.instructions;
  }

  /** @returns True when the tool requires authentication. */
  requiresAuth(): boolean {
    return this.spec.requiresAuth;
  }
}
