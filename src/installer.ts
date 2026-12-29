/**
 * Installer — code-audit install subcommand logic.
 *
 * Copies the skill folder to agent-specific paths and optionally wires hooks.
 * Phase 0 live-docs verification (2026-07-19):
 *   - Cursor: project-only skills, ~/.cursor/skills/ does NOT exist
 *   - Codex: both ~/.codex/skills/ (user) and .codex/skills/ (project)
 *   - Cursor afterFileEdit is advisory only (cannot block retroactively)
 *   - Codex PostToolUse is blocking (exit 2 replaces tool result)
 */

import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import chalk from 'chalk';
import { PACKAGE_VERSION } from './constants.js';
import { getPinnedCliRoot } from './dataPaths.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// How long to wait for the pinned-CLI warm before giving up (never fatal).
const NPM_CACHE_WARM_TIMEOUT_MS = 60_000;

// Source: the repo's skill folder (shipped in the npm package at dist/../plugin/skills/code-auditor)
const SKILL_SOURCE = join(__dirname, '..', 'plugin', 'skills', 'code-auditor');

interface AgentInfo {
  name: string;
  displayName: string;
  userPath: string | null; // null = user scope not supported
  projectPath: string;
  hooksAvailable: boolean;
  hookType: 'blocking' | 'advisory' | 'none';
}

const AGENTS: AgentInfo[] = [
  {
    name: 'claude',
    displayName: 'Claude Code',
    userPath: join(homedir(), '.claude', 'skills'),
    projectPath: '.claude/skills',
    hooksAvailable: true,
    hookType: 'blocking',
  },
  {
    name: 'cursor',
    displayName: 'Cursor',
    userPath: null, // Cursor skills are project-only (verified 2026-07-19)
    projectPath: '.cursor/skills',
    hooksAvailable: true,
    hookType: 'advisory',
  },
  {
    name: 'codex',
    displayName: 'Codex',
    userPath: join(homedir(), '.codex', 'skills'),
    projectPath: '.codex/skills',
    hooksAvailable: true,
    hookType: 'blocking',
  },
  {
    name: 'gemini',
    displayName: 'Gemini CLI',
    userPath: join(homedir(), '.gemini', 'skills'),
    projectPath: '.gemini/skills',
    hooksAvailable: false,
    hookType: 'none',
  },
  {
    name: 'agents',
    displayName: 'Other SKILL.md agents',
    userPath: join(homedir(), '.agents', 'skills'),
    projectPath: '.agents/skills',
    hooksAvailable: false,
    hookType: 'none',
  },
  {
    name: 'zcode',
    displayName: 'ZCode',
    userPath: join(homedir(), '.agents', 'skills'), // ZCode reads the .agents skills convention
    projectPath: '.agents/skills',
    hooksAvailable: false, // ZCode hooks are plugin-scoped (hooks/hooks.json), not file-based
    hookType: 'none',
  },
];

/**
 * Options for installing the code-auditor skill into an agent: which agent, user or
 * project scope, whether to wire hooks, or just list support.
 */
export interface InstallOptions {
  agent: string;        // claude | cursor | codex | gemini | agents | all
  scope: 'user' | 'project';
  hooks: boolean;       // offer hook wiring (default true; --no-hooks to skip)
  list: boolean;        // print support matrix and exit
}

/**
 * The outcome of installing into one agent: where the skill went, whether it installed
 * and wired hooks, or why it was skipped.
 */
export interface InstallResult {
  agent: string;
  displayName: string;
  skillPath: string;
  installed: boolean;
  hooksWired: boolean;
  skipped: boolean;
  skipReason?: string;
}

/**
 * Main entry point for `code-audit install`.
 *
 * @param options - Install options (agent, scope, hooks, list).
 * @returns A promise that resolves when installation completes.
 */
export async function runInstall(options: InstallOptions): Promise<void> {
  if (options.list) {
    await printMatrix();
    return;
  }

  const agentsToInstall = options.agent === 'all'
    ? AGENTS
    : AGENTS.filter(a => a.name === options.agent);

  if (agentsToInstall.length === 0) {
    console.error(chalk.red(`Unknown agent: "${options.agent}". Use --list to see available agents.`));
    process.exit(1);
  }

  // Verify source skill folder exists
  try {
    await fs.access(join(SKILL_SOURCE, 'SKILL.md'));
  } catch {
    console.error(chalk.red(`Skill source not found at ${SKILL_SOURCE}. Is the package installed correctly?`));
    process.exit(1);
  }

  const results: InstallResult[] = [];

  for (const agent of agentsToInstall) {
    const result = await installForAgent(agent, options.scope, options.hooks);
    results.push(result);
  }

  // Warm the pinned-CLI install dir for this exact version so the hook's
  // last-resort path (npm install to a deterministic dir + absolute-path invoke)
  // is not a multi-second download on the first edit. Non-fatal: a failed warm
  // just means the hook pays the cold-start cost once on first use.
  await warmPinnedCli(PACKAGE_VERSION);

  // Print summary
  console.log(chalk.blue('\n── Install summary ──'));
  for (const r of results) {
    if (r.skipped) {
      console.log(`  ${chalk.yellow('⊘')} ${r.displayName}: ${chalk.dim(r.skipReason)}`);
    } else {
      const parts: string[] = [`${chalk.green('✓')} ${r.displayName}: skill → ${r.skillPath}`];
      if (r.hooksWired) parts.push('hooks wired');
      console.log(`  ${parts.join(', ')}`);
    }
  }
  console.log('');
}

/**
 * Warm the pinned-CLI install dir for this exact version.
 *
 * The marketplace hook's last-resort path installs `code-auditor-mcp@<version>` to
 * a deterministic cache dir and invokes `node_modules/.bin/code-audit` by absolute
 * path — NOT `npx -p <pkg>@<version> code-audit`, which a same-named binary earlier
 * in PATH (a global shim, or a volta shim) shadows. On a cold cache that install is
 * a multi-second download (the package bundles every platform's native binaries),
 * so the FIRST Write/Edit after a plugin install would block on a network fetch —
 * the kind of apparent hang people disable hooks over. Pre-install it here so the
 * first edit is warm.
 *
 * The dir must match `pinDir()` in plugin/scripts/hook.mjs exactly, so the
 * hook's resolver and this warm target the same location.
 *
 * Non-fatal by design: a failed warm (offline, registry error) leaves the hook to
 * pay the cold-start cost on first use, which is strictly better than failing the
 * install over a warm-the-cache nicety.
 *
 * @param packageVersion - Exact version to warm into the pinned-CLI cache dir.
 * @returns A promise that resolves when the warm completes (or fails/times out non-fatally).
 */
export function warmPinnedCli(packageVersion: string): Promise<void> {
  const dir = join(getPinnedCliRoot(), packageVersion);
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    const child = spawn('npm', [
      'install', '--prefer-offline', '--prefix', dir,
      `code-auditor-mcp@${packageVersion}`,
      '--no-audit', '--no-fund', '--ignore-scripts', '--silent',
    ], {
      stdio: 'ignore',
    });
    const timer = setTimeout(() => {
      child.kill();
      done();
    }, NPM_CACHE_WARM_TIMEOUT_MS);
    child.once('error', () => {
      clearTimeout(timer);
      done();
    });
    child.once('exit', () => {
      clearTimeout(timer);
      done();
    });
  });
}

/**
 * The pinned-CLI invocation for a hook subcommand (Spec 61 R5.2).
 *
 * Cursor (`cursor-hook`) and Codex (`codex-hook`) hook commands must run the
 * *pinned* CLI (`code-auditor-mcp@<PACKAGE_VERSION>`) rather than whatever
 * `code-audit` happens to be on PATH — otherwise the hook is running an
 * unpinned binary. Centralizing the command string means the pin is asserted by
 * a unit test rather than left to a string literal buried in the switch.
 */
export function pinnedCliCommand(subcommand: string): string {
  return `npx -y -p code-auditor-mcp@${PACKAGE_VERSION} code-audit ${subcommand}`;
}

/**
 * Print the support matrix (--list).
 */
async function printMatrix(): Promise<void> {
  const packageVersion = PACKAGE_VERSION;
  console.log(chalk.blue('\ncode-audit install — Support Matrix'));
  console.log(chalk.gray(`Version: ${packageVersion}`));
  console.log(chalk.gray(`Source: ${SKILL_SOURCE}`));
  console.log(chalk.gray('Verified against docs: 2026-07-19\n'));

  // Header
  console.log(
    `${chalk.bold('Agent'.padEnd(18))} ${chalk.bold('Skill (user)'.padEnd(42))} ${chalk.bold('Skill (project)'.padEnd(22))} ${chalk.bold('Hooks'.padEnd(14))} ${chalk.bold('Installed')}`
  );
  console.log(chalk.gray('─'.repeat(105)));

  for (const agent of AGENTS) {
    const userPath = agent.userPath
      ? join(agent.userPath, 'code-auditor')
      : chalk.dim('(project-only)');
    const projectPath = join(agent.projectPath, 'code-auditor');
    const hookInfo = agent.hooksAvailable
      ? `yes (${agent.hookType})`
      : 'no';

    // Check if installed
    const projectFull = resolve(process.cwd(), agent.projectPath, 'code-auditor');
    let installed = 'no';
    try {
      await fs.access(join(projectFull, 'SKILL.md'));
      installed = chalk.green('yes (project)');
    } catch {
      if (agent.userPath) {
        try {
          await fs.access(join(agent.userPath, 'code-auditor', 'SKILL.md'));
          installed = chalk.green('yes (user)');
        } catch {
          installed = chalk.red('no');
        }
      } else {
        installed = chalk.red('no');
      }
    }

    console.log(
      `${agent.displayName.padEnd(18)} ${String(userPath).padEnd(42)} ${String(projectPath).padEnd(22)} ${hookInfo.padEnd(14)} ${installed}`
    );
  }
  console.log('');
}

/**
 * Install the skill for one agent.
 */
async function installForAgent(
  agent: AgentInfo,
  scope: 'user' | 'project',
  offerHooks: boolean,
): Promise<InstallResult> {
  const result: InstallResult = {
    agent: agent.name,
    displayName: agent.displayName,
    skillPath: '',
    installed: false,
    hooksWired: false,
    skipped: false,
  };

  // Determine the target path
  let targetParent: string | null = null;

  if (scope === 'user') {
    if (!agent.userPath) {
      result.skipped = true;
      result.skipReason = `${agent.displayName} does not support user-scope skills (project-only). Use --scope project.`;
      console.log(chalk.yellow(`⊘ ${agent.displayName}: user-scope not supported. Skills are project-only. Use --scope project.`));
      return result;
    }
    targetParent = agent.userPath;
  } else {
    targetParent = resolve(process.cwd(), agent.projectPath);
  }

  const targetDir = join(targetParent, 'code-auditor');

  // Check if the parent tool directory exists (for --agent all, skip if tool not present)
  if (scope === 'user' && agent.userPath) {
    try {
      await fs.access(agent.userPath);
    } catch {
      result.skipped = true;
      result.skipReason = `Parent directory ${agent.userPath} does not exist (${agent.displayName} not installed?).`;
      console.log(chalk.yellow(`⊘ ${agent.displayName}: ${agent.userPath} not found — skipping (tool not installed?).`));
      return result;
    }
  }

  // Create the target directory
  await fs.mkdir(targetDir, { recursive: true });

  // Copy skill files
  const skillFiles = ['SKILL.md', 'SKILL-SEARCH.md', 'SKILL-RULE-KINDS.md'];
  for (const file of skillFiles) {
    const src = join(SKILL_SOURCE, file);
    try {
      await fs.copyFile(src, join(targetDir, file));
    } catch (err) {
      // Source file missing — skip (non-fatal: SKILL.md is required, companions are optional)
      if (file === 'SKILL.md') throw err;
    }
  }

  result.skillPath = targetDir;
  result.installed = true;
  console.log(chalk.green(`✓ ${agent.displayName}: skill installed to ${targetDir}`));

  // Hook wiring (only for agents with hook support, and only with confirmation)
  if (offerHooks && agent.hooksAvailable) {
    const wired = await offerHookWiring(agent, scope);
    result.hooksWired = wired;
  }

  return result;
}

/**
 * Offer to wire hooks for an agent. Shows the exact JSON and requires confirmation.
 * Returns true if hooks were wired, false if user declined.
 */
async function offerHookWiring(agent: AgentInfo, scope: 'user' | 'project'): Promise<boolean> {
  const hookConfig = getHookConfig(agent, scope);
  if (!hookConfig) return false;

  const { configFile, json } = hookConfig;

  // In non-interactive mode (--hooks or --no-hooks flag), we already got the answer
  // For simplicity in CLI mode, always show the proposed change and ask via inquirer
  console.log(chalk.cyan(`\n  Hook wiring for ${agent.displayName}:`));
  console.log(chalk.gray(`  File: ${configFile}`));
  console.log(chalk.gray(`  Will add:`));
  console.log(chalk.dim(`  ${JSON.stringify(json, null, 2).replace(/\n/g, '\n  ')}`));

  // Use inquirer for confirmation
  try {
    const inquirer = (await import('inquirer')).default;
    const { confirmed } = await inquirer.prompt({
      type: 'confirm',
      name: 'confirmed',
      message: `  Write this hook config to ${basename(configFile)}?`,
      default: false,
    } as any);

    if (!confirmed) {
      console.log(chalk.yellow(`  ⊘ Hook wiring skipped for ${agent.displayName}`));
      return false;
    }

    // Ensure directory exists
    await fs.mkdir(dirname(configFile), { recursive: true });

    // Check if config already exists; merge if so
    let existing: any = {};
    try {
      const raw = await fs.readFile(configFile, 'utf-8');
      existing = JSON.parse(raw);
    } catch {
      // File doesn't exist or is invalid — start fresh
    }

    // Merge the hook entry
    const merged = deepMerge(existing, json);
    await fs.writeFile(configFile, JSON.stringify(merged, null, 2) + '\n');
    console.log(chalk.green(`  ✓ Hook wired for ${agent.displayName}`));
    return true;
  } catch {
    // inquirer not available or user aborted — skip hook wiring
    console.log(chalk.yellow(`  ⊘ Hook wiring skipped for ${agent.displayName} (non-interactive). Use --hooks to force.`));
    return false;
  }
}

/**
 * Get the hook config snippet for a given agent.
 */
function getHookConfig(agent: AgentInfo, scope: 'user' | 'project'): { configFile: string; json: any } | null {
  switch (agent.name) {
    case 'claude': {
      // Claude Code uses plugin.json, not per-project hooks.json
      // For --agent claude, we tell the user to use the plugin instead
      console.log(chalk.yellow(`  ⊘ Claude Code uses the code-auditor plugin for hooks, not direct hook wiring.`));
      console.log(chalk.gray(`    Use: claude plugin install code-auditor`));
      return null;
    }

    case 'cursor': {
      const configFile = scope === 'user'
        ? join(homedir(), '.cursor', 'hooks.json')
        : resolve(process.cwd(), '.cursor', 'hooks.json');
      return {
        configFile,
        json: {
          hooks: {
            afterFileEdit: [
              {
                command: pinnedCliCommand('cursor-hook'),
              },
            ],
          },
        },
      };
    }

    case 'codex': {
      const configFile = scope === 'user'
        ? join(homedir(), '.codex', 'hooks.json')
        : resolve(process.cwd(), '.codex', 'hooks.json');
      return {
        configFile,
        json: {
          hooks: {
            PostToolUse: [
              {
                matcher: 'apply_patch',
                hooks: [
                  {
                    type: 'command',
                    command: pinnedCliCommand('codex-hook'),
                  },
                ],
              },
            ],
          },
        },
      };
    }

    default:
      return null;
  }
}

/**
 * Deep merge two objects. b's values take precedence over a's.
 */
function deepMerge(a: any, b: any): any {
  if (typeof a !== 'object' || a === null || Array.isArray(a)) return b ?? a;
  if (typeof b !== 'object' || b === null || Array.isArray(b)) return b;
  const result = { ...a };
  for (const key of Object.keys(b)) {
    result[key] = deepMerge(a[key], b[key]);
  }
  return result;
}
