/**
 * A daemon whose audit never returned is killed by its watchdog, which first
 * records the stall in a marker beside the daemon log. These tests pin what
 * that marker means to the rest of the tool: a hook reports a broken run that
 * names the deadline (exit 1, never a silent pass), and nothing respawns a
 * daemon into the same stall while the marker is recent.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveDaemonStallPath } from '../dataPaths.js';
import { readDaemonStall, describeDaemonStall, resolveDaemon, STALL_COOLDOWN_MS } from './resolve.js';
import { runCliInProcess } from '../../test/hermetic/cli.js';

function writeStall(root: string, at: number, extra: Record<string, unknown> = {}): void {
  const marker = resolveDaemonStallPath(root);
  mkdirSync(path.dirname(marker), { recursive: true });
  writeFileSync(marker, JSON.stringify({ at, stallMs: 120_000, pid: 1, logPath: '/logs/d.log', ...extra }));
}

describe('daemon stall marker', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'ca-stall-'));
    rmSync(resolveDaemonStallPath(root), { force: true });
  });

  it('reads a recent stall', () => {
    const at = Date.now();
    writeStall(root, at);
    expect(readDaemonStall(root, at + 1_000)).toEqual({ at, stallMs: 120_000, logPath: '/logs/d.log' });
  });

  it('ignores a stall older than the cooldown, a missing marker, and a malformed one', () => {
    const at = Date.now();
    writeStall(root, at);
    expect(readDaemonStall(root, at + STALL_COOLDOWN_MS)).toBeNull();
    rmSync(resolveDaemonStallPath(root));
    expect(readDaemonStall(root)).toBeNull();
    writeFileSync(resolveDaemonStallPath(root), '{"at":"yesterday"}');
    expect(readDaemonStall(root)).toBeNull();
  });

  it('names the deadline, the time and the log in its report', () => {
    const text = describeDaemonStall({ at: Date.UTC(2026, 11, 18, 12), stallMs: 120_000, logPath: '/logs/d.log' });
    expect(text).toContain('broken run');
    expect(text).toContain('120s deadline');
    expect(text).toContain('2026-12-18T12:00:00.000Z');
    expect(text).toContain('/logs/d.log');
  });

  it('resolves a project with no daemon and a recent stall as stalled', async () => {
    writeStall(root, Date.now());
    const resolved = await resolveDaemon(root);
    expect(resolved.mode).toBe('stalled');
    expect(resolved.stall?.stallMs).toBe(120_000);
  });

  // Starting a daemon spawns a process, which the hermetic layer refuses with
  // an error naming `daemon/main`; that refusal is the probe for "tried to start".
  it('makes a hook-mode `changed` exit 1 with the stall report and start no daemon', async () => {
    writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;\n');
    writeStall(root, Date.now());
    const result = await runCliInProcess(['changed', '--json', 'a.ts'], {
      cwd: root,
      env: { CODE_AUDITOR_HOOK: '1' },
    });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('120s deadline');
    expect(result.stderr).not.toContain('daemon/main');
  });

  it('starts a daemon as before when nothing stalled', async () => {
    writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;\n');
    const result = await runCliInProcess(['changed', '--json', 'a.ts'], {
      cwd: root,
      env: { CODE_AUDITOR_HOOK: '1' },
    });
    expect(result.stderr).toContain('daemon/main');
    expect(result.stderr).not.toContain('deadline');
  });
});
