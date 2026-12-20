#!/usr/bin/env node
/**
 * verify-known-answers.mjs — the `verify:known-answers` release gate.
 *
 * Replays every pin in specs/known-answers.json: real defects from memos,
 * owncast and Kong, each with the files before and at its fix vendored under
 * test-fixtures/known-answers/<id>/{pre,fix}/ (licenses alongside). The built
 * CLI audits each side; the answer is a hit when the rule reports the pinned
 * line before the fix and not the fixed statement after (see known-answers.mjs).
 * A lost answer fails the release, naming the answer, the rule and the line.
 *
 * Audits run into a temporary cache and report directory, removed afterwards.
 *
 * Exit code: 0 iff every answer is a hit; 1 otherwise.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judgeAnswer, pinProblems } from './known-answers.mjs';

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(APP_ROOT, 'dist', 'cli.js');
const FIXTURES = join(APP_ROOT, 'test-fixtures', 'known-answers');

/** Audit one vendored side; its findings and the answer file's lines. */
function auditSide(dir, file, scratch, label) {
  const out = join(scratch, label);
  const res = spawnSync(process.execPath, [CLI, 'audit', '--path', dir, '-f', 'json', '-o', out], {
    env: { ...process.env, CODE_AUDITOR_TELEMETRY: '0', XDG_CACHE_HOME: join(scratch, `${label}.cache`) },
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(`audit of ${dir} exited ${res.status}: ${(res.stderr || res.stdout).slice(-400)}`);
  const report = JSON.parse(readFileSync(join(out, 'audit-report.json'), 'utf8'));
  const all = [...(report.violations ?? []), ...Object.values(report.analyzerResults ?? {}).flatMap((a) => a.violations ?? [])];
  const findings = all.map((v) => ({ rule: v.rule, file: String(v.file), line: v.line, message: String(v.message ?? '') }));
  return { findings, lines: readFileSync(join(dir, file), 'utf8').split('\n') };
}

function main() {
  if (!existsSync(CLI)) {
    console.error(`✗ verify:known-answers: ${CLI} is missing — run the build first`);
    return 1;
  }
  const pins = JSON.parse(readFileSync(join(APP_ROOT, 'specs', 'known-answers.json'), 'utf8')).answers;
  const shape = pinProblems(pins);
  if (shape.length > 0) {
    for (const p of shape) console.error(`✗ ${p}`);
    return 1;
  }
  const scratch = mkdtempSync(join(tmpdir(), 'ca-known-answers-'));
  let failed = 0;
  try {
    for (const answer of pins) {
      const base = join(FIXTURES, answer.id);
      const pre = auditSide(join(base, 'pre'), answer.file, scratch, `${answer.id}-pre`);
      const fix = answer.fixRemovesFile ? { findings: [], lines: [] } : auditSide(join(base, 'fix'), answer.file, scratch, `${answer.id}-fix`);
      const verdict = judgeAnswer(answer, pre, fix);
      if (verdict.hit) {
        console.log(`  HIT   ${answer.id}  ${answer.rule}  ${answer.repo} ${answer.file}:${answer.line} (${answer.preSha} → ${answer.fixSha})`);
      } else {
        failed++;
        for (const p of verdict.problems) console.error(`  LOST  ${p}`);
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  if (failed > 0) {
    console.error(`✗ verify:known-answers: ${failed} of ${pins.length} known answers lost`);
    return 1;
  }
  console.log(`✓ verify:known-answers: all ${pins.length} known answers hit (reported before the fix, not after)`);
  return 0;
}

process.exit(main());
