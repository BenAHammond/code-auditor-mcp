/**
 * The release gate's daemon smoke dismisses a real finding. On a machine that
 * opted in to telemetry, that test dismissal must not reach the feedback
 * service: every process the smoke spawns runs in `smokeEnv`, which forces
 * telemetry off whatever the persisted opt-in says. The dismissal itself is
 * still recorded locally.
 *
 * The opt-in here points at a listener on 127.0.0.1, never at the real
 * service. A control run of the same dismissal without the smoke environment
 * reaches the listener, so the test would catch the override being removed.
 *
 * Integration suite — runs the built CLI on a temporary project.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { accessSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTelemetryOptIn } from '../../installConfig.js';
// @ts-expect-error — a plain ESM script with no type declarations.
import { smokeEnv } from '../../../scripts/smokeEnv.mjs';

const APP = path.resolve(__dirname, '../../..');
const CLI = path.join(APP, 'dist/cli.js');

/** Run the built CLI asynchronously (the listener shares this event loop). */
function run(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ status: number; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.on('close', (status) => resolve({ status: status ?? 1, stdout }));
  });
}

/** An undocumented eight-parameter function: one parameter-count finding. */
const SOURCE = 'export function wide(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number): number {\n  return a + b + c + d + e + f + g + h;\n}\n';

describe('the daemon smoke never sends telemetry', () => {
  let dir: string;
  let server: Server;
  let received = 0;
  let base: NodeJS.ProcessEnv;
  let fingerprint: string;
  let project: string;

  beforeAll(async () => {
    accessSync(CLI);
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-smoke-tele-')));
    server = createServer((req, res) => {
      received++;
      req.resume();
      res.writeHead(204).end();
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;

    // A machine that opted in, against the local listener.
    const configHome = path.join(dir, 'config');
    setTelemetryOptIn({ enabled: true, endpoint: `http://127.0.0.1:${port}/ingest` }, path.join(configHome, 'code-auditor'));
    base = { ...process.env, XDG_CONFIG_HOME: configHome, CODE_AUDITOR_DATA_DIR: path.join(dir, 'data') };
    delete base.CODE_AUDITOR_TELEMETRY;

    project = path.join(dir, 'proj');
    mkdirSync(path.join(project, 'src'), { recursive: true });
    writeFileSync(path.join(project, 'src/wide.ts'), SOURCE);
    const out = path.join(dir, 'out');
    await run(['audit', '--path', '.', '--format', 'json', '--output', out], project, smokeEnv(base, path.join(dir, 'cache')));
    const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
    const violations = Object.values(report.analyzerResults as Record<string, { violations?: Array<{ rule: string; fingerprint?: string }> }>)
      .flatMap((r) => r.violations ?? []);
    fingerprint = violations.find((v) => v.rule === 'parameter-count')?.fingerprint ?? '';
    expect(fingerprint).not.toBe('');
  }, 240_000);

  afterAll(async () => {
    await new Promise<void>((r) => server?.close(() => r()));
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('a dismissal in the smoke environment sends nothing and is recorded locally', async () => {
    received = 0;
    const result = await run(['dismiss', fingerprint, '--reason', 'smoke-test dismissal'], project, smokeEnv(base, path.join(dir, 'cache')));
    expect(result.status).toBe(0);
    expect(received).toBe(0);
    const dismissals = path.join(project, '.codeauditor.dismissals.json');
    expect(existsSync(dismissals)).toBe(true);
    expect(readFileSync(dismissals, 'utf-8')).toContain('smoke-test dismissal');
  }, 120_000);

  it('control: the same dismissal outside the smoke environment reaches the opted-in endpoint', async () => {
    received = 0;
    const result = await run(['dismiss', fingerprint, '--reason', 'control dismissal'], project, base);
    expect(result.status).toBe(0);
    expect(received).toBe(1);
  }, 120_000);
});
