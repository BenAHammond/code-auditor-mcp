/**
 * The per-project daemon, end to end: a real DaemonCore and its socket face run
 * in this process (Unix sockets are served in memory), and the CLI talks to it
 * exactly as an agent's hook does.
 * - `daemon status` reports absent with nothing listening, indexing while the
 *   seed audit runs, and ready once it has finished.
 * - In hook mode `changed` never audits in process: while the daemon is still
 *   indexing it passes silently, and once ready it serves the edited file's
 *   findings from the daemon (exit 2 on a gating finding).
 * - A file edited after the seed is stale: hook mode passes silently rather than
 *   trust the old answer, and a direct `changed` audits it in process instead.
 * - `daemon stop` asks the daemon to shut down over the socket.
 * The daemon here runs with this process's cwd, outside the project, as one
 * started by `daemon start -p <project>` from another directory does: its
 * answers must not depend on where it was started (invariant findings carry a
 * project-relative path).
 *
 * Integration suite — the in-process CLI on the in-memory filesystem.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath, utimes } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { runCliInProcess, type CliResult } from '../../../test/hermetic/cli.js';
import { DaemonCore } from '../../daemon/core.js';
import { SocketFace } from '../../daemon/socketServer.js';
import { resolveDaemonSocketPath } from '../../dataPaths.js';

const ENV = { CODE_AUDITOR_TELEMETRY: '0', CODE_AUDITOR_HOOK: undefined };
const HOOK = { ...ENV, CODE_AUDITOR_HOOK: '1' };

let project: string;
let core: DaemonCore;
let face: SocketFace;
let seeded: Promise<void>;
let shutdownReason: string | undefined;

async function cli(args: string[], env: Record<string, string | undefined> = ENV): Promise<CliResult> {
  return runCliInProcess(args, { cwd: project, env });
}

async function status(): Promise<{ running: boolean; mode: string; state?: { status: string } }> {
  return JSON.parse((await cli(['daemon', 'status', '--json'])).stdout);
}

/** The rules `changed --json` reports for one file, as `rule line`. */
function rulesOf(out: CliResult): string[] {
  return (JSON.parse(out.stdout) as { violations: Array<{ rule: string; line: number }> }).violations
    .map((v) => `${v.rule} ${v.line}`).sort();
}

const BAD = "import { chunk } from 'lodash';\n\n/** Splits a list in two. */\nexport function halves(xs: number[]): number[][] {\n  return chunk(xs, 2);\n}\n";

describe('the daemon serves the gate', () => {
  beforeAll(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'ca-daemon-')));
    for (const [rel, text] of Object.entries({
      'package.json': JSON.stringify({ name: 'daemon', version: '1.0.0' }),
      '.codeauditor.json': JSON.stringify({
        rules: [{ id: 'no-lodash', kind: 'import-ban', severity: 'critical', module: 'lodash', message: 'Use the standard library' }],
      }),
      'src/bad.ts': BAD,
      'src/clean.ts': '/** Doubles a number. */\nexport function double(n: number): number {\n  return n * 2;\n}\n',
    })) {
      await mkdir(join(project, rel, '..'), { recursive: true });
      await writeFile(join(project, rel), text);
    }
  }, 60_000);

  afterAll(async () => {
    await core?.shutdown('test-end');
    await face?.stop();
    await rm(project, { recursive: true, force: true });
  });

  it('with nothing listening, status is absent', async () => {
    expect(await status()).toMatchObject({ running: false, mode: 'absent' });
  });

  it('while the seed audit runs, status is indexing and the hook passes silently', async () => {
    core = new DaemonCore({ projectRoot: project, idleTimeoutMs: 600_000 });
    core.on('shutdown', (reason: string) => { shutdownReason = reason; });
    face = new SocketFace({ core, socketPath: resolveDaemonSocketPath(project) });
    await face.start();
    // The socket answers before the seed starts: a client sees `starting`, never a refusal.
    expect(await status()).toMatchObject({ running: true, mode: 'not-ready' });
    const hook = await cli(['changed', '--json', 'src/bad.ts'], HOOK);
    expect(hook.exitCode).toBe(0);
    expect(hook.stdout).toBe('');
    seeded = core.start();
  });

  it('once seeded, status is ready and the hook serves the file\'s findings from the daemon', async () => {
    await seeded;
    expect(await status()).toMatchObject({ running: true, mode: 'ready', state: { status: 'ready' } });
    // Hook mode never audits in process, so a finding here came from the daemon.
    const bad = await cli(['changed', '--json', 'src/bad.ts'], HOOK);
    expect(bad.exitCode).toBe(2);
    expect(rulesOf(bad)).toContain('no-lodash 1');
    const clean = await cli(['changed', '--json', 'src/clean.ts'], HOOK);
    expect(clean.exitCode).toBe(0);
    expect(rulesOf(clean)).toEqual([]);
  }, 120_000);

  it('a file edited after the seed is stale: the hook passes silently, a direct run audits it', async () => {
    const fixed = BAD.replace("import { chunk } from 'lodash';\n", '').replace('chunk(xs, 2)', '[xs]');
    await writeFile(join(project, 'src/bad.ts'), fixed);
    const later = new Date(Date.now() + 60_000);
    await utimes(join(project, 'src/bad.ts'), later, later);

    const hook = await cli(['changed', '--json', 'src/bad.ts'], HOOK);
    expect(hook.exitCode).toBe(0);
    expect(hook.stdout).toBe('');

    const direct = await cli(['changed', '--json', 'src/bad.ts']);
    expect(direct.exitCode).toBe(0);
    expect(rulesOf(direct)).not.toContain('no-lodash 1');
  }, 120_000);

  it('`daemon stop` shuts the daemon down over the socket', async () => {
    const stop = await cli(['daemon', 'stop']);
    expect(stop.stdout).toContain('Shutdown requested');
    expect(shutdownReason).toBeDefined();
  });
});
