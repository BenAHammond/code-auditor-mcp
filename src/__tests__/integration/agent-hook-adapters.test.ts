/**
 * The Codex and Cursor hook adapters, end to end through the CLI
 * (`code-audit codex-hook` / `code-audit cursor-hook`): the agent's event JSON on
 * stdin, a scoped audit of the edited file, and the agent-facing answer on stdout
 * with the exit code that blocks (2) or lets the edit through (0).
 * - An edit that breaks a project invariant is blocked, and the answer names the
 *   rule, file, line and message. A clean file passes (exit 0).
 * - A malformed event, a non-edit tool, or an event without a file never wedges
 *   the agent: exit 0, nothing on stdout.
 * - The project root comes from the event's `cwd`, else CLAUDE_PROJECT_DIR, else
 *   the process cwd; the file path from `file_path` or, for Codex, `path`.
 * - A finding the user dismissed does not block, as it does not block `changed`.
 * - A clean edit's answer is empty: no note about database packages the project
 *   does not use (the removed `manifest-stale` diagnostic).
 *
 * Integration suite — the in-process CLI on the in-memory filesystem.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { runCliInProcess, type CliResult } from '../../../test/hermetic/cli.js';

const ENV = { CODE_AUDITOR_TELEMETRY: '0', CLAUDE_PROJECT_DIR: undefined };

let project: string;
let elsewhere: string;

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), text);
  }
}

async function hook(kind: 'codex' | 'cursor', event: unknown, opts: { cwd?: string; env?: Record<string, string | undefined> } = {}): Promise<CliResult> {
  return runCliInProcess([`${kind}-hook`], {
    cwd: opts.cwd ?? elsewhere,
    env: { ...ENV, ...opts.env },
    stdin: typeof event === 'string' ? event : JSON.stringify(event),
  });
}

/** The rules a Codex answer names, as `rule file:line`. */
function codexFindings(out: CliResult): string[] {
  const body = JSON.parse(out.stdout) as { decision: string; violations: Array<{ rule: string; file: string; line: number }> };
  expect(body.decision).toBe('block');
  return body.violations.map((v) => `${v.rule} ${v.file.replace(`${project}/`, '')}:${v.line}`).sort();
}

const codexEdit = (file: string, extra: Record<string, unknown> = {}) => ({ cwd: project, tool_name: 'apply_patch', tool_input: { file_path: file }, ...extra });
const cursorEdit = (file: string, extra: Record<string, unknown> = {}) => ({ cwd: project, tool_name: 'Write', tool_input: { file_path: file }, ...extra });

describe('agent hook adapters', () => {
  beforeAll(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'ca-hooks-')));
    elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'ca-hooks-other-')));
    await writeTree(project, {
      'package.json': JSON.stringify({ name: 'hooks', version: '1.0.0' }),
      '.codeauditor.json': JSON.stringify({
        rules: [{ id: 'no-lodash', kind: 'import-ban', severity: 'critical', module: 'lodash', message: 'Use the standard library' }],
      }),
      'src/bad.ts': "import { chunk } from 'lodash';\n\n/** Splits a list in two. */\nexport function halves(xs: number[]): number[][] {\n  return chunk(xs, Math.ceil(xs.length / 2));\n}\n",
      'src/clean.ts': '/** Doubles a number. */\nexport function double(n: number): number {\n  return n * 2;\n}\n',
      'src/dismissed.ts': "import { uniq } from 'lodash';\n\n/** Removes duplicates. */\nexport function distinct(xs: number[]): number[] {\n  return uniq(xs);\n}\n",
    });
    await writeTree(elsewhere, { 'package.json': JSON.stringify({ name: 'other', version: '1.0.0' }) });
  }, 60_000);

  afterAll(async () => {
    await rm(project, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  });

  it('Codex: an edit that breaks an invariant is blocked, naming the rule and line', async () => {
    const out = await hook('codex', codexEdit('src/bad.ts'));
    expect(out.exitCode).toBe(2);
    expect(codexFindings(out)).toEqual(['no-lodash src/bad.ts:1']);
    expect(out.stdout).toContain('Use the standard library');
  });

  it('Cursor: the same edit is blocked, with the finding in additional_context', async () => {
    const out = await hook('cursor', cursorEdit('src/bad.ts'));
    expect(out.exitCode).toBe(2);
    const { additional_context } = JSON.parse(out.stdout) as { additional_context: string };
    expect(additional_context).toMatch(/\[critical\] .*src\/bad\.ts:1\*\* — .*Use the standard library/);
    expect(additional_context).toContain('The edit has been blocked.');
  });

  it('a clean file passes, with no violation and no note about unused database packages', async () => {
    const codex = await hook('codex', codexEdit('src/clean.ts'));
    expect(codex.exitCode).toBe(0);
    const body = JSON.parse(codex.stdout) as { decision: string; violations: unknown[]; diagnostics: Array<{ kind: string }> };
    expect(body.decision).toBe('info');
    expect(body.violations).toEqual([]);
    expect(body.diagnostics.map((d) => d.kind)).toEqual(['partial-import-graph']);

    const cursor = await hook('cursor', cursorEdit('src/clean.ts'));
    expect(cursor.exitCode).toBe(0);
    const { additional_context } = JSON.parse(cursor.stdout) as { additional_context: string };
    expect(additional_context).not.toContain('violation');
    expect(additional_context).not.toMatch(/manifest-stale|our list names/);
  });

  it('a malformed event, a non-edit tool or an event with no file never wedges the agent', async () => {
    const events: Array<['codex' | 'cursor', unknown]> = [
      ['codex', ''],
      ['codex', '{not json'],
      ['codex', { cwd: project, tool_input: {} }],
      ['cursor', '{not json'],
      ['cursor', { cwd: project, tool_name: 'Shell', tool_input: { file_path: 'src/bad.ts' } }],
      ['cursor', { cwd: project, tool_name: 'Write', tool_input: {} }],
    ];
    for (const [kind, event] of events) {
      const out = await hook(kind, event);
      expect({ kind, event, exitCode: out.exitCode, stdout: out.stdout }).toEqual({ kind, event, exitCode: 0, stdout: '' });
    }
  });

  it('Cursor accepts the Claude Code compat shape (Edit, toolInput)', async () => {
    const out = await hook('cursor', { cwd: project, tool_name: 'Edit', toolInput: { file_path: 'src/bad.ts' } });
    expect(out.exitCode).toBe(2);
  });

  it('the project root falls back from the event cwd to CLAUDE_PROJECT_DIR to the process cwd', async () => {
    const noCwd = { tool_name: 'apply_patch', tool_input: { path: 'src/bad.ts' } };
    expect((await hook('codex', noCwd, { env: { CLAUDE_PROJECT_DIR: project } })).exitCode).toBe(2);
    expect((await hook('codex', noCwd, { cwd: project })).exitCode).toBe(2);
    // Resolved against the other project, the file does not exist there: nothing to block.
    expect((await hook('codex', noCwd)).exitCode).toBe(0);
  });

  it('a dismissed finding does not block, as it does not block `changed`', async () => {
    const changed = await runCliInProcess(['changed', '--json', 'src/dismissed.ts'], { cwd: project, env: ENV });
    const found = (JSON.parse(changed.stdout) as { violations: Array<{ rule: string; fingerprint: string }> }).violations
      .filter((v) => v.rule === 'no-lodash');
    expect(found).toHaveLength(1);
    const dismissed = await runCliInProcess(['dismiss', found[0].fingerprint, '--reason', 'kept on purpose', '--no-telemetry', '-p', project], { cwd: project, env: ENV });
    expect(dismissed.exitCode).toBe(0);
    expect((await runCliInProcess(['changed', '--json', 'src/dismissed.ts'], { cwd: project, env: ENV })).exitCode).toBe(0);

    for (const out of [await hook('codex', codexEdit('src/dismissed.ts')), await hook('cursor', cursorEdit('src/dismissed.ts'))]) {
      expect(out.exitCode).toBe(0);
    }
  });
});
