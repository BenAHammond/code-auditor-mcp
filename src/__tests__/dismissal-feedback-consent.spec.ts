/**
 * The first dismissal at an interactive terminal asks once whether to share
 * anonymous dismissal feedback; headless and flagged runs never ask; and
 * `report-fp` prints an issue URL that carries no code.
 *
 * Hermetic: the CLI runs in-process (test/hermetic/cli.ts) on an in-memory
 * project, the terminal is a test double (setConsentTerminal), and the opt-in
 * endpoint is a closed loopback port, so a "yes" sends nowhere.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess } from '../../test/hermetic/cli.js';
import { ISSUES_URL, askOn, falsePositiveIssueUrl, setConsentTerminal } from '../feedbackConsent.js';
import { PassThrough, Readable } from 'node:stream';

/** An undocumented eight-parameter function: one parameter-count finding. */
const SOURCE = 'export function wide(alpha: number, beta: number, c: number, d: number, e: number, f: number, g: number, h: number): number {\n  return alpha + beta + c + d + e + f + g + h;\n}\n';
const CLOSED_ENDPOINT = 'http://127.0.0.1:9/ingest';

let dir: string;
let project: string;
let fingerprint: string;

/** A terminal double: whether it is interactive, the answer it gives, and how often it was asked. */
function fakeTerminal(interactive: boolean, answer: string): { asked: number } {
  const seen = { asked: 0 };
  setConsentTerminal({
    interactive: () => interactive,
    ask: async () => {
      seen.asked++;
      return answer;
    },
  });
  return seen;
}

/** A fresh config home per test: no telemetry choice recorded yet. */
function freshConfigHome(name: string): string {
  const home = path.join(dir, name);
  mkdirSync(home, { recursive: true });
  return home;
}

function telemetryFile(configHome: string): string {
  return path.join(configHome, 'code-auditor', 'telemetry.json');
}

async function dismiss(configHome: string, extra: string[] = [], env: Record<string, string | undefined> = {}) {
  return runCliInProcess(
    ['dismiss', fingerprint, '--reason', 'intentional wide API', '--telemetry-endpoint', CLOSED_ENDPOINT, ...extra],
    { cwd: project, env: { XDG_CONFIG_HOME: configHome, CODE_AUDITOR_TELEMETRY: undefined, ...env } },
  );
}

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-consent-')));
  project = path.join(dir, 'proj');
  mkdirSync(path.join(project, 'src'), { recursive: true });
  writeFileSync(path.join(project, 'src', 'wide.ts'), SOURCE);
  const out = path.join(dir, 'out');
  const audit = await runCliInProcess(['audit', '--path', '.', '--format', 'json', '--output', out], {
    cwd: project,
    env: { XDG_CONFIG_HOME: freshConfigHome('audit-config'), CODE_AUDITOR_TELEMETRY: '0' },
  });
  expect(audit.exitCode).toBe(0);
  const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
  const violations = Object.values(report.analyzerResults as Record<string, { violations?: Array<{ rule: string; fingerprint?: string }> }>)
    .flatMap((r) => r.violations ?? []);
  fingerprint = violations.find((v) => v.rule === 'parameter-count')?.fingerprint ?? '';
  expect(fingerprint).not.toBe('');
}, 120_000);

afterEach(() => setConsentTerminal(null));
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('asked once on first dismissal', () => {
  it('asks at an interactive terminal with no recorded choice, says what is and is not sent, persists yes, and never asks again', async () => {
    const home = freshConfigHome('yes');
    const term = fakeTerminal(true, 'y');
    const first = await dismiss(home);
    expect(first.exitCode).toBe(0);
    expect(term.asked).toBe(1);
    expect(first.stderr).toContain('Share anonymous dismissal feedback');
    expect(first.stderr).toContain('Never sent: file paths, identifiers, literals or any source text');
    expect(JSON.parse(readFileSync(telemetryFile(home), 'utf-8')).enabled).toBe(true);

    const second = await dismiss(home);
    expect(second.exitCode).toBe(0);
    expect(term.asked).toBe(1);
    expect(second.stderr).not.toContain('Share anonymous dismissal feedback');
  }, 120_000);

  it('treats anything but yes as no, persists it, and never asks again', async () => {
    const home = freshConfigHome('no');
    const term = fakeTerminal(true, '');
    expect((await dismiss(home)).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(telemetryFile(home), 'utf-8')).enabled).toBe(false);
    expect((await dismiss(home)).exitCode).toBe(0);
    expect(term.asked).toBe(1);
  }, 120_000);
});

describe('never prompts headless', () => {
  it('does not ask when no terminal is attached, records nothing, and exits 0', async () => {
    const home = freshConfigHome('headless');
    const term = fakeTerminal(false, 'y');
    const result = await dismiss(home);
    expect(result.exitCode).toBe(0);
    expect(term.asked).toBe(0);
    expect(existsSync(telemetryFile(home))).toBe(false);
  }, 120_000);

  it('does not ask when CODE_AUDITOR_TELEMETRY is set, even at a terminal', async () => {
    const home = freshConfigHome('env');
    const term = fakeTerminal(true, 'y');
    const result = await dismiss(home, [], { CODE_AUDITOR_TELEMETRY: '0' });
    expect(result.exitCode).toBe(0);
    expect(term.asked).toBe(0);
    expect(existsSync(telemetryFile(home))).toBe(false);
  }, 120_000);

  it('does not ask when the invocation passes --no-telemetry', async () => {
    const home = freshConfigHome('flag');
    const term = fakeTerminal(true, 'y');
    const result = await dismiss(home, ['--no-telemetry']);
    expect(result.exitCode).toBe(0);
    expect(term.asked).toBe(0);
  }, 120_000);
});

describe('report-fp carries no code', () => {
  it('prints an issue URL with rule, version, signature and reason, and no path, identifier, literal or source text', async () => {
    const result = await runCliInProcess(['report-fp', fingerprint, '--reason', 'the API is wide on purpose'], {
      cwd: project,
      env: { XDG_CONFIG_HOME: freshConfigHome('report'), CODE_AUDITOR_TELEMETRY: '0' },
    });
    expect(result.exitCode).toBe(0);
    const url = new URL(result.stdout.trim());
    expect(`${url.origin}${url.pathname}`).toBe(`${ISSUES_URL}/new`);
    const body = url.searchParams.get('body') ?? '';
    const title = url.searchParams.get('title') ?? '';
    expect(title).toContain('parameter-count');
    expect(body).toContain('`parameter-count`');
    expect(body).toMatch(/\*\*Version:\*\* \d+\.\d+\.\d+/);
    expect(body).toMatch(/\*\*Structural signature:\*\* `[^`]+`/);
    expect(body).toContain('the API is wide on purpose');
    for (const leak of ['wide.ts', 'src/', project, 'wide(', 'alpha', 'beta', 'number']) {
      expect(body + title).not.toContain(leak);
    }
  }, 120_000);

  it('uses the reason recorded when the finding was dismissed', async () => {
    const home = freshConfigHome('recorded');
    fakeTerminal(false, '');
    expect((await dismiss(home)).exitCode).toBe(0);
    const result = await runCliInProcess(['report-fp', fingerprint], { cwd: project, env: { XDG_CONFIG_HOME: home, CODE_AUDITOR_TELEMETRY: '0' } });
    expect(result.exitCode).toBe(0);
    expect(new URL(result.stdout.trim()).searchParams.get('body')).toContain('intentional wide API');
  }, 120_000);
});

describe('falsePositiveIssueUrl', () => {
  it('keeps the link under 8 KB for a very large function', () => {
    const url = falsePositiveIssueUrl({
      schema: 1, install_id: 'x', v: '1.2.3', rule: 'function-length', level: 'high',
      reason: 'generated', signature: 'statement_block ( '.repeat(2000), lang: 'typescript', ts: '2026-12-19T00:00:00Z',
    });
    expect(url.length).toBeLessThan(8000);
    expect(new URL(url).searchParams.get('body')).toContain(' …`');
  });
});

describe('the terminal question', () => {
  it('resolves with an empty answer (a no) when input closes before a line is typed', async () => {
    const answer = await askOn(Readable.from([]), new PassThrough(), 'Share? [y/N] ');
    expect(answer).toBe('');
  });

  it('resolves with the typed line', async () => {
    expect(await askOn(Readable.from(['y\n']), new PassThrough(), 'Share? [y/N] ')).toBe('y');
  });
});

describe('ISSUES_URL', () => {
  it('is package.json bugs.url', () => {
    const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf-8'));
    expect(ISSUES_URL).toBe(pkg.bugs.url);
  });
});
