/**
 * Run the code-audit CLI from a test. A plain module, not a spec: importing a
 * spec file registers its tests in the importer, so every file that took
 * `runCli` from `cli-integration.spec.ts` re-ran that file's ~40 CLI tests.
 */
import { accessSync } from 'fs';
import { join } from 'path';
import { execSync } from 'child_process';

const CLI_SCRIPT = join(__dirname, '..', 'cli.ts');

/**
 * Build the right command for invoking the CLI.
 * Prefer `node dist/cli.js` (built); fall back to `npx tsx src/cli.ts` (dev).
 *
 * @param args The CLI arguments.
 * @returns The shell command.
 */
export function cliCommand(args: string): string {
  const distCli = join(__dirname, '..', '..', 'dist', 'cli.js');
  try {
    accessSync(distCli);
    return `node "${distCli}" ${args}`;
  } catch {
    return `npx tsx "${CLI_SCRIPT}" ${args}`;
  }
}

/**
 * Run the CLI in `cwd` with its data directory there too.
 *
 * @param args The CLI arguments.
 * @param cwd The working directory (and CODE_AUDITOR_DATA_DIR).
 * @returns The output streams and exit code.
 */
export function runCli(args: string, cwd: string): { stdout: string; stderr: string; exitCode: number } {
  const cmd = cliCommand(args);
  try {
    const stdout = execSync(cmd, {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 30_000,
      env: { ...process.env, CODE_AUDITOR_DATA_DIR: cwd },
    });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (err: any) {
    return {
      stdout: err.stdout || '',
      stderr: err.stderr || '',
      exitCode: err.status || 1,
    };
  }
}
