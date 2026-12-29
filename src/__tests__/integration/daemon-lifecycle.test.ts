/**
 * A daemon never outlives the clients that asked for it, and never spins on a root
 * far larger than its project:
 * - file changes are not client contact: a daemon whose tree keeps changing, and
 *   that nobody asks, exits at its idle timeout;
 * - a first audit past `seedTimeoutMs` is abandoned and recorded as a stall a hook
 *   reports, naming the root and how to narrow it;
 * - the watcher counts only files the audit reads: not build output (`dist/`), not
 *   a path the config excludes;
 * - a file that changes while a re-audit runs is queued for the next one, not dropped.
 *
 * Integration suite: a real DaemonCore on a temporary project.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { setTimeout as sleep } from 'timers/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { DaemonCore, isSourcePath } from '../../daemon/core.js';
import { readDaemonStall, describeDaemonStall, stallRefusal } from '../../daemon/resolve.js';
import { parseArgs } from '../../daemon/args.js';
import { resolveDaemonStallPath } from '../../dataPaths.js';
import { fakeGit, resetGit } from '../../../test/hermetic/git.js';

const SRC = '/** Doubles a number. */\nexport function double(n: number): number {\n  return n * 2;\n}\n';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const c of cleanup.splice(0)) await c(); });

async function project(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ca-daemon-life-')));
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'package.json'), '{"name":"life"}');
  await writeFile(join(dir, 'src/a.ts'), SRC);
  cleanup.push(() => rm(dir, { recursive: true, force: true }), () => rm(resolveDaemonStallPath(dir), { force: true }));
  return dir;
}

/** The reason the core shut down, once it does. */
function shutdownOf(core: DaemonCore): Promise<string> {
  return new Promise((resolve) => core.on('shutdown', (reason: string) => resolve(reason)));
}

describe('daemon lifecycle', () => {
  it('exits at its idle timeout while its tree keeps changing and no client asks', async () => {
    const dir = await project();
    const core = new DaemonCore({ projectRoot: dir, idleTimeoutMs: 1_500 });
    cleanup.push(() => core.shutdown('test-end'));
    const down = shutdownOf(core);
    await core.start();
    let stop = false;
    void (async () => { for (let i = 0; !stop; i++) { await writeFile(join(dir, 'src/a.ts'), `${SRC}// ${i}\n`); await sleep(200); } })();
    const reason = await Promise.race([down, sleep(8_000).then(() => 'still running')]);
    stop = true;
    expect(reason).toBe('idle timeout');
  }, 30_000);

  it('abandons a first audit past seedTimeoutMs and records a stall a hook reports', async () => {
    const dir = await project();
    const core = new DaemonCore({ projectRoot: dir, idleTimeoutMs: 600_000, seedTimeoutMs: 1 });
    cleanup.push(() => core.shutdown('test-end'));
    const down = shutdownOf(core);
    await core.start();
    expect(await down).toBe('seed timeout');
    const stall = readDaemonStall(dir) ?? expect.unreachable('no stall recorded');
    expect(stall).toMatchObject({ reason: 'seed', projectRoot: dir });
    expect(describeDaemonStall(stall)).toContain('`includePaths` or `excludePaths`');
    // An editor or hook start refuses to seed into it (an editor restarts a server
    // that exits, so it would loop); an explicit `daemon start` (--retry) runs.
    expect(stallRefusal(dir, parseArgs(['--lsp', dir]).retry)).toContain('broken run');
    expect(stallRefusal(dir, parseArgs(['--retry', dir]).retry)).toBeNull();
  }, 30_000);

  it('keeps a change that arrives while a re-audit runs, for the next one', async () => {
    const dir = await project();
    const core = new DaemonCore({ projectRoot: dir, idleTimeoutMs: 600_000 });
    cleanup.push(() => core.shutdown('test-end'));
    await core.start();
    // White-box: a re-audit is running, and a file the watcher saw change waits for it.
    const inside = core as unknown as { reindexing: boolean; pendingWatchPaths: Set<string>; reconcile(): Promise<void> };
    inside.reindexing = true;
    inside.pendingWatchPaths.add(join(dir, 'src/a.ts'));
    await inside.reconcile();
    expect([...inside.pendingWatchPaths]).toEqual([join(dir, 'src/a.ts')]);
  }, 30_000);

  it('counts only files the audit reads as changes', () => {
    const root = '/p';
    expect(isSourcePath('/p/src/a.ts', root)).toBe(true);
    expect(isSourcePath('/p/dist/a.js', root)).toBe(false);
    expect(isSourcePath('/p/node_modules/x/index.js', root)).toBe(false);
    expect(isSourcePath('/p/vendor/a.ts', root, { excludePaths: ['vendor/**'] })).toBe(false);
    expect(isSourcePath('/p/src/a.ts', root, { includePaths: ['lib/**'] })).toBe(false);
  });

  // A root inside a repository (a monorepo package) has no `.git` of its own: git
  // run at the root answers with the enclosing repository's rules, as discovery reads them.
  it('reads .gitignore from git at a root that is inside a repository', () => {
    fakeGit(({ args, cwd }) => (args.includes('ls-files') && cwd === '/mono/pkg' ? 'gen/\0' : undefined));
    cleanup.push(async () => resetGit());
    expect(isSourcePath('/mono/pkg/gen/out.ts', '/mono/pkg')).toBe(false);
    expect(isSourcePath('/mono/pkg/src/a.ts', '/mono/pkg')).toBe(true);
  });
});
