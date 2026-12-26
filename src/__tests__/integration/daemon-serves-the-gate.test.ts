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
 * - The daemon's watcher re-audits what an edit touches: a new source file and
 *   an edited dotenv file (`.env.test` is read as `.env`) are served by the hook
 *   once the warm re-audit lands.
 * - `daemon stop` asks the daemon to shut down over the socket.
 * - A recorded stall (the watchdog killed a daemon whose audit never returned)
 *   makes a hook-mode `changed` a loud broken run naming the deadline, and no
 *   daemon is started into the same stall; with no stall a daemon is started.
 * The daemon here runs with this process's cwd, outside the project, as one
 * started by `daemon start -p <project>` from another directory does: its
 * answers must not depend on where it was started (invariant findings carry a
 * project-relative path).
 *
 * Integration suite — the in-process CLI on the in-memory filesystem.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath, utimes } from 'fs/promises';
import { setTimeout as sleep } from 'timers/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { runCliInProcess, type CliResult } from '../../../test/hermetic/cli.js';
import { DaemonCore } from '../../daemon/core.js';
import { SocketFace } from '../../daemon/socketServer.js';
import { resolveDaemonSocketPath, resolveDaemonStallPath } from '../../dataPaths.js';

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

  it('the watcher re-audits a new source file and an edited dotenv file', async () => {
    // Before the edit lands, a file the snapshot never recorded is stale: silent.
    for (const [rel, text] of [
      ['src/late.ts', BAD],
      ['config/.env.test', 'API_URL=http://localhost:3000\n'],
    ]) {
      await mkdir(join(project, rel, '..'), { recursive: true });
      await writeFile(join(project, rel), text);
    }
    // The warm re-audit is debounced; poll the hook until the daemon serves it.
    async function served(rel: string): Promise<CliResult> {
      for (let i = 0; i < 100; i++) {
        const out = await cli(['changed', '--json', rel], HOOK);
        if (out.stdout !== '') return out;
        await sleep(100);
      }
      throw new Error(`the daemon never re-audited ${rel}`);
    }
    const late = await served('src/late.ts');
    expect(late.exitCode).toBe(2);
    expect(rulesOf(late)).toContain('no-lodash 1');
    // Served at all is the point: a dotenv edit the watcher dropped would stay
    // stale, and the hook would stay silent. (This project is not a git repo, so
    // the committed-dotenv secret rule has nothing to report here.)
    const env = await served('config/.env.test');
    expect(env.exitCode).toBe(0);
    expect(rulesOf(env)).toEqual([]);
  }, 120_000);

  it('`daemon stop` shuts the daemon down over the socket', async () => {
    const stop = await cli(['daemon', 'stop']);
    expect(stop.stdout).toContain('Shutdown requested');
    expect(shutdownReason).toBeDefined();
  });
});

describe('a recorded daemon stall', () => {
  let root: string;

  async function hookChanged(): Promise<CliResult> {
    return runCliInProcess(['changed', '--json', 'a.ts'], { cwd: root, env: HOOK });
  }

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'ca-stall-')));
    await writeFile(join(root, 'a.ts'), 'export const a = 1;\n');
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // Starting a daemon spawns a process, which the hermetic layer refuses with an
  // error naming `daemon/main`: that refusal is the probe for "tried to start".
  it('with no stall, hook mode starts a daemon', async () => {
    const out = await hookChanged();
    expect(out.stderr).toContain('daemon/main');
    expect(out.stderr).not.toContain('deadline');
  });

  it('a recent stall is a broken run naming the deadline and log, and starts no daemon', async () => {
    const marker = resolveDaemonStallPath(root);
    await mkdir(join(marker, '..'), { recursive: true });
    await writeFile(marker, JSON.stringify({ at: Date.now(), stallMs: 120_000, pid: 1, logPath: '/logs/d.log' }));
    const out = await hookChanged();
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain('broken run');
    expect(out.stderr).toContain('120s deadline');
    expect(out.stderr).toContain('/logs/d.log');
    expect(out.stderr).not.toContain('daemon/main');
  });

  it('a stall older than the cooldown, or a malformed marker, is ignored', async () => {
    const marker = resolveDaemonStallPath(root);
    await writeFile(marker, JSON.stringify({ at: Date.now() - 2 * 60 * 60 * 1000, stallMs: 120_000, pid: 1, logPath: '/logs/d.log' }));
    expect((await hookChanged()).stderr).toContain('daemon/main');
    await writeFile(marker, '{"at":"yesterday"}');
    expect((await hookChanged()).stderr).toContain('daemon/main');
  });
});
